// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL 17 security, RBAC, and PDPL invariant suite for Vy-to-HR Pack #11
// (`offboarding_expenses_and_commission_pack`, #14336 / PR #14345):
// - Direct k-anonymity (k >= 2) and complementary suppression across:
//   - `offboarding.estimatedFinalPayNet` (`employeeCount === 1 || nonZeroContributors === 1`).
//   - `staffExpenses.buckets` (`draft`/`submitted`/`approvedUnsettled`/`approvedSettled` <-> `totalActive`),
//     including single-employee suppression across all active buckets (`#14421`).
//   - `staffExpenses.softCapsSuppressed` (solo distinct non-erased contributor in branch/entity scope).
//   - `salesCommissions.buckets` (`approvedSynced`/`approvedUnsynced` <-> `totalApproved`, independent
//     `draftCommission` including `line_kind = 'adjustment'` / `draftClawback`), including both
//     `nonZeroLineContributors === 1` and `nonZeroNetContributors === 1` canceling clawback cascades.
// - `erased_at IS NULL` exclusion across offboarding, staff expenses (including duplicate pool,
//   cross-table `business_trip_expense` `tripErasedJoin` / `tripLeFilter`, and soft-cap contributor
//   counts), and sales commissions.
// - Undisclosed exit exclusion (`ended_on IS NULL`, #13735) and `is_sensitive = true` exit journey
//   item exclusion.
// - Global-pack (`localization_pack = 'global'`) offboarding readiness parity (drops VN-only
//   03/TNCN, D02, and VAT threshold flags), USD formatting on `staffExpenses`, and VND formatting
//   on `salesCommissions`.
// - Strict zero-PII boundary: zero employee names, vendor names, invoice numbers, receipt filenames,
//   receipt SHA-256 hashes, notes, decision notes, sealed values, UUIDs, or individual/suppressed amounts.
// - RBAC and tenancy denials matching `hr_operations_pulse` semantics: member, viewer, cross-admin
//   `expectedOwnerUserId`, NULL `expectedOwnerUserId`, real company/member MCP grants, real
//   `member_vy` agent context, cross-org `legalEntityId`, and same-org multi-entity isolation
//   (including cross-entity duplicate invoice isolation).
// - Optional `stageTasks: true` creates strictly one generic zero-count admin-only reminder (VI/EN).
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under
// test and ./fixtures/.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  HR_VY_OPS_DISPATCH_COMMAND,
  HR_VY_OPS_READINESS_QUERY,
  type HrVyOpsDispatchResult,
  type HrVyOpsReadinessResult,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, memberVyRuntime, type UserActor } from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import {
  createDbPool,
  createRawPool,
  dropTestDatabase,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const MONTH = '2026-10';

type Pack11 = Extract<
  HrVyOpsDispatchResult['pack'],
  { kind: 'offboarding_expenses_and_commission_pack' }
>;

suite('invariant: Vy-to-HR Pack #11 PDPL suppression and RBAC (#14411)', () => {
  const dbName = `ludy_inv_hr_vy_p11_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  let adminUrl = '';
  let ids: DbIdentifiers | undefined;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;

  let owner = '';
  let adminA = '';
  let adminB = '';
  let member = '';
  let viewer = '';
  let otherOwner = '';

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const companyMcp = (userId: string, grantId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: {
      grantId,
      clientId: `client-${grantId}`,
      clientName: 'Vy MCP',
      scopes: ['ludy.read'],
      kind: 'company',
    },
  });
  const memberMcp = (userId: string, grantId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: {
      grantId,
      clientId: `client-${grantId}`,
      clientName: 'Member MCP',
      scopes: ['ludy.read'],
      kind: 'member',
    },
  });

  async function expectRefused(
    promise: Promise<unknown>,
    status: number,
    code?: string,
  ): Promise<DomainError> {
    try {
      await promise;
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError);
      const de = err as DomainError;
      expect(de.status).toBe(status);
      if (code !== undefined) expect(de.code).toBe(code);
      return de;
    }
    throw new Error(`Expected DomainError(${status}${code ? `, ${code}` : ''}) but call resolved`);
  }

  function expectPack11(res: HrVyOpsDispatchResult): Pack11 {
    expect(res.pack.kind).toBe('offboarding_expenses_and_commission_pack');
    if (res.pack.kind !== 'offboarding_expenses_and_commission_pack') {
      throw new Error(`Expected offboarding_expenses_and_commission_pack, got ${res.pack.kind}`);
    }
    return res.pack;
  }

  function assertNoSecrets(payload: unknown, secrets: readonly string[], label: string): void {
    const serialized = JSON.stringify(payload);
    for (const secret of secrets) {
      expect(serialized, `${label} leaked forbidden value: ${secret}`).not.toContain(secret);
    }
  }

  async function createCaseOrg(
    name: string,
  ): Promise<{ orgId: string; entityId: string; caseOwner: string }> {
    const db = createDb(appPool);
    const caseOwner = await upsertIdentity(db, {
      issuer: 'inv-hr-vy-pack11-14411',
      subject: `case-owner-${randomUUID()}`,
      email: `case-owner-${randomUUID().slice(0, 8)}@inv-pack11.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(caseOwner), name);
    const entityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;
    return { orgId, entityId, caseOwner };
  }

  async function seedDraftRunWithPayLines(
    targetOrg: string,
    targetEntity: string,
    createdBy: string,
    runMonth: string,
    lines: ReadonlyArray<{ employeeId: string; net: string }>,
  ): Promise<string> {
    const runId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_run (org_id, id, legal_entity_id, month, status, working_days, created_by)
       VALUES ($1, $2, $3, $4, 'draft', 22, $5)`,
      [targetOrg, runId, targetEntity, runMonth, createdBy],
    );
    for (const l of lines) {
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_line
           (org_id, id, legal_entity_id, run_id, employee_id, kind, status,
            gross, employee_insurance, employer_insurance, union_fee,
            taxable_income, pit, net, employer_cost, inputs, created_by)
         VALUES
           ($1, $2, $3, $4, $5, 'pay', 'calculated',
            $6::numeric(20,2), 0.00, 0.00, 0.00,
            $6::numeric(20,2), 0.00, $6::numeric(20,2), $6::numeric(20,2), '{}'::jsonb, $7)`,
        [targetOrg, randomUUID(), targetEntity, runId, l.employeeId, l.net, createdBy],
      );
    }
    return runId;
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end();
    }

    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    ids = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(
      adminUrl,
      { ludy_app: 'inv-app-pw', ludy_worker: 'inv-worker-pw' },
      ids,
    );

    const appUrl = new URL(adminUrl);
    appUrl.username = ids.roleName('ludy_app');
    appUrl.password = 'inv-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = ids.roleName('ludy_worker');
    workerUrl.password = 'inv-worker-pw';

    adminPool = createRawPool({ connectionString: adminUrl, max: 4 }, ids);
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 6 }, ids);
    workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 4 }, ids);

    const appDb = createDb(appPool);
    rt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.test' }), ...hrQueries],
    });
    const workerDb = createDb(workerPool);
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.test' }), ...hrQueries],
    });

    const mkUser = (tag: string) =>
      upsertIdentity(appDb, {
        issuer: 'inv-hr-vy-pack11-14411',
        subject: `${tag}-${randomUUID()}`,
        email: `${tag}-${randomUUID().slice(0, 8)}@inv-pack11.test`,
        name: null,
      });

    owner = await mkUser('owner');
    adminA = await mkUser('admin-a');
    adminB = await mkUser('admin-b');
    member = await mkUser('member');
    viewer = await mkUser('viewer');
    otherOwner = await mkUser('other-owner');
  }, 120_000);

  afterAll(async () => {
    await Promise.all([workerPool?.end(), appPool?.end(), adminPool?.end()]);
    if (!ADMIN) return;
    await dropTestDatabase(ADMIN, dbName);
  }, 60_000);

  it('Case 1: enforces undisclosed exit (#13735) and is_sensitive exclusion, erased_at IS NULL, k-anonymity, complementary suppression, zero PII, same-org duplicate isolation, and generic zero-count VI task staging', async () => {
    const { orgId } = await createOrg(rt, asUser(owner), 'Inv Pack11 Main Org');
    const entityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin')`,
      [orgId, adminA],
    );

    const readiness = await rt.query<HrVyOpsReadinessResult>(
      HR_VY_OPS_READINESS_QUERY,
      {},
      { actor: asUser(adminA), orgId },
    );
    expect(readiness.appEnabled).toBe(true);
    expect(readiness.supportedPacks).toContain('offboarding_expenses_and_commission_pack');

    const eExit1 = randomUUID();
    const eExitUndisclosed = randomUUID();
    const eExitErased = randomUUID();
    const eStaff1 = randomUUID();
    const eStaff2 = randomUUID();
    const secretVendor = 'Secret Grab Vendor 14411';
    const secretInvoice = 'INV-SECRET-14411';
    const secretNote = 'Private receipt memo 14411';
    const secretClawbackNote = 'Secret clawback note 14411';
    const secretCommNote = 'Secret commission note 14411';
    const secretSealedId = 'ludy:s1:00000000-0000-4000-8000-000000000011:id1';

    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee
         (org_id, id, legal_entity_id, display_name, status, ended_on, erased_at, tax_code_sealed, national_id_sealed, insurance_number_sealed, created_by)
       VALUES
         ($1, $2, $7, 'Secret Exit Alpha 14411', 'ended', '2026-10-15'::date, NULL, NULL, $9, NULL, $8),
         ($1, $3, $7, 'Secret Exit Undisclosed 14411', 'active', NULL, NULL, 'ludy:s1:00000000-0000-4000-8000-000000000012:taxu', NULL, 'ludy:s1:00000000-0000-4000-8000-000000000012:bhxhu', $8),
         ($1, $4, $7, 'Erased Exit 14411', 'ended', '2010-01-01'::date, pg_catalog.now(), NULL, NULL, NULL, $8),
         ($1, $5, $7, 'Secret Staff Beta 14411', 'active', NULL, NULL, 'ludy:s1:00000000-0000-4000-8000-000000000013:taxb', NULL, 'ludy:s1:00000000-0000-4000-8000-000000000013:bhxhb', $8),
         ($1, $6, $7, 'Secret Staff Gamma 14411', 'active', NULL, NULL, 'ludy:s1:00000000-0000-4000-8000-000000000014:taxg', NULL, 'ludy:s1:00000000-0000-4000-8000-000000000014:bhxhg', $8)`,
      [orgId, eExit1, eExitUndisclosed, eExitErased, eStaff1, eStaff2, entityId, owner, secretSealedId],
    );

    // Disclosed exit gets a non-zero net line (solo exit -> suppressed, amount must not leak).
    await seedDraftRunWithPayLines(orgId, entityId, owner, MONTH, [
      { employeeId: eExit1, net: '12345678.00' },
    ]);

    // Pending task + non-sensitive & sensitive exit journey items for disclosed exit and undisclosed exit.
    await adminPool.query(
      `INSERT INTO ludy_hr.offboarding_task (org_id, id, legal_entity_id, employee_id, title, category, status, created_by)
       VALUES
         ($1, $2, $3, $4, 'Return laptop 14411', 'asset', 'pending', $6),
         ($1, $5, $3, $7, 'Undisclosed exit task 14411', 'handover', 'pending', $6)`,
      [orgId, randomUUID(), entityId, eExit1, randomUUID(), owner, eExitUndisclosed],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_journey_item
         (org_id, id, legal_entity_id, employee_id, journey_kind, milestone, category, title, owner_role, status, is_sensitive, created_by)
       VALUES
         ($1, $2, $5, $6, 'exit', 'exit', 'knowledge_transfer', 'Public handover 14411', 'hr', 'pending', false, $8),
         ($1, $3, $5, $6, 'exit', 'exit', 'offboarding_admin', 'Sensitive HR note 14411', 'hr', 'pending', true, $8),
         ($1, $4, $5, $7, 'exit', 'exit', 'knowledge_transfer', 'Undisclosed handover 14411', 'hr', 'pending', false, $8)`,
      [orgId, randomUUID(), randomUUID(), randomUUID(), entityId, eExit1, eExitUndisclosed, owner],
    );

    // Open salary advance for Settlement Hub blocker parity.
    await adminPool.query(
      `INSERT INTO ludy_hr.salary_advance_request
         (org_id, id, legal_entity_id, employee_id, month, amount, status, created_by)
       VALUES ($1, $2, $3, $4, $5, 1000000, 'approved', $6)`,
      [orgId, randomUUID(), entityId, eExit1, MONTH, owner],
    );

    // Staff expense policy (entity-wide soft cap 1M, VAT threshold 200k).
    await adminPool.query(
      `INSERT INTO ludy_hr.staff_expense_policy
         (org_id, id, legal_entity_id, work_location_id, category, monthly_soft_cap_vnd, vat_invoice_threshold_vnd, require_receipt, active, created_by)
       VALUES ($1, $2, $3, NULL, 'transport_grab', 1000000, 200000, false, true, $4)`,
      [orgId, randomUUID(), entityId, owner],
    );
    const claimSubId = randomUUID();
    const claimApp1Id = randomUUID();
    const claimApp2Id = randomUUID();
    const claimErasedId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.staff_expense_claim
         (org_id, id, legal_entity_id, employee_id, category, expense_on, amount, vendor_name, invoice_number, has_vat_invoice, description, status, created_by)
       VALUES
         ($1, $2, $6, $7, 'transport_grab', '2026-10-10'::date, 1100000, $10, $11, false, $12, 'submitted', $13),
         ($1, $3, $6, $8, 'transport_grab', '2026-10-10'::date, 1100000, $10, $11, true, $12, 'approved', $13),
         ($1, $4, $6, $9, 'transport_grab', '2026-10-11'::date, 500000, NULL, NULL, true, NULL, 'approved', $13),
         ($1, $5, $6, $14, 'transport_grab', '2026-10-10'::date, 1100000, $10, $11, false, $12, 'draft', $13)`,
      [
        orgId,
        claimSubId,
        claimApp1Id,
        claimApp2Id,
        claimErasedId,
        entityId,
        eStaff1,
        eStaff2,
        eExit1,
        secretVendor,
        secretInvoice,
        secretNote,
        owner,
        eExitErased,
      ],
    );

    // Sales commissions:
    // - eStaff1: 1 draft clawback (-500000) -> solo, directly suppressed.
    // - eStaff1 & eStaff2: 2 approved unsynced commissions (+3000000, +4000000) -> k = 2, visible.
    // - eExitErased: 1 draft commission (+2000000) -> excluded, counted in erasedExcludedCount.
    // - eStaff2: 1 rejected (+999000) and 1 cancelled (+888000) -> counted, excluded from active buckets.
    const commDraftClawbackId = randomUUID();
    const commApp1Id = randomUUID();
    const commApp2Id = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.commission_statement_line
         (org_id, id, legal_entity_id, period_month, employee_id, line_kind, source_kind, settlement_state, split_pct, eligible_revenue_vnd, effective_rate_pct, commission_amount_vnd, status, note, decision_note, reviewed_by, reviewed_at, created_by)
       VALUES
         ($1, $2, $8, $11, $9, 'clawback', 'manual_batch', 'manual', 100, 0, 0, -500000, 'draft', $12, NULL, NULL, NULL, $14),
         ($1, $3, $8, $11, $9, 'commission', 'manual_batch', 'manual', 100, 30000000, 10, 3000000, 'approved', $13, 'Decision secret 1', $14, pg_catalog.now(), $14),
         ($1, $4, $8, $11, $10, 'commission', 'manual_batch', 'manual', 100, 40000000, 10, 4000000, 'approved', $13, 'Decision secret 2', $14, pg_catalog.now(), $14),
         ($1, $5, $8, $11, $15, 'commission', 'manual_batch', 'manual', 100, 20000000, 10, 2000000, 'draft', NULL, NULL, NULL, NULL, $14),
         ($1, $6, $8, $11, $10, 'commission', 'manual_batch', 'manual', 100, 9990000, 10, 999000, 'rejected', 'Rejected secret', 'Reject note', $14, pg_catalog.now(), $14),
         ($1, $7, $8, $11, $10, 'commission', 'manual_batch', 'manual', 100, 8880000, 10, 888000, 'cancelled', 'Cancelled secret', NULL, NULL, NULL, $14)`,
      [
        orgId,
        commDraftClawbackId,
        commApp1Id,
        commApp2Id,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        entityId,
        eStaff1,
        eStaff2,
        MONTH,
        secretClawbackNote,
        secretCommNote,
        owner,
        eExitErased,
      ],
    );

    // Same-org second legal entity with an identical duplicate invoice claim must NOT leak into entityId.
    const secondEntityId = randomUUID();
    const eOtherLe = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, tax_code, is_default, created_by)
       VALUES ($1, $2, 'Inv Pack11 Second Entity', 'company', '0109998811', false, $3)`,
      [orgId, secondEntityId, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES ($1, $2, $3, 'Other LE Staff 14411', 'active', $4)`,
      [orgId, eOtherLe, secondEntityId, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.staff_expense_claim
         (org_id, id, legal_entity_id, employee_id, category, expense_on, amount, vendor_name, invoice_number, has_vat_invoice, status, created_by)
       VALUES ($1, $2, $3, $4, 'transport_grab', '2026-10-10'::date, 1100000, $5, $6, true, 'approved', $7)`,
      [orgId, randomUUID(), secondEntityId, eOtherLe, secretVendor, secretInvoice, owner],
    );

    const res = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'offboarding_expenses_and_commission_pack',
        month: MONTH,
        legalEntityId: entityId,
        stageTasks: true,
        language: 'vi',
      },
      { actor: asUser(adminA), orgId, idempotencyKey: `inv-p11-c1-${randomUUID().slice(0, 8)}` },
    );

    expect(res.autoApproved).toBe(0);
    expect(res.autoTerminated).toBe(0);
    expect(res.outboundSendsCreated).toBe(0);
    expect(res.requiresHumanApproval).toBe(true);
    expect(res.stagedTaskIds).toHaveLength(1);

    assertNoSecrets(
      res,
      [
        'Secret Exit Alpha 14411',
        'Secret Exit Undisclosed 14411',
        'Erased Exit 14411',
        'Secret Staff Beta 14411',
        'Secret Staff Gamma 14411',
        'Other LE Staff 14411',
        'Return laptop 14411',
        'Sensitive HR note 14411',
        'Undisclosed handover 14411',
        secretVendor,
        secretInvoice,
        secretNote,
        secretClawbackNote,
        secretCommNote,
        'Decision secret 1',
        'Decision secret 2',
        'Rejected secret',
        'Cancelled secret',
        'ludy:s1:',
        secretSealedId,
        '12345678',
        '1100000',
        '500000',
        '2700000',
        '3000000',
        '4000000',
        '2000000',
        '999000',
        '888000',
        eExit1,
        eExitUndisclosed,
        eExitErased,
        eStaff1,
        eStaff2,
        eOtherLe,
        claimSubId,
        claimApp1Id,
        claimApp2Id,
        claimErasedId,
        commDraftClawbackId,
        commApp1Id,
        commApp2Id,
      ],
      'Case 1 Pack #11 result',
    );

    // Generic zero-count VI reminder only (unassigned, org-visible task must hold zero HR details).
    const taskRowVi = (
      await adminPool.query<{ title: string; description: string; assignee_position_id: string | null }>(
        `SELECT title, description, assignee_position_id FROM ludy_kernel.task WHERE org_id = $1 AND id = $2`,
        [orgId, res.stagedTaskIds[0]!],
      )
    ).rows[0]!;
    expect(taskRowVi.assignee_position_id).toBeNull();
    expect(taskRowVi.title).not.toMatch(/\d/);
    expect(taskRowVi.description).not.toMatch(/\d/);
    assertNoSecrets(
      taskRowVi,
      ['Secret Exit Alpha 14411', secretVendor, secretInvoice, '12345678'],
      'Case 1 staged VI task',
    );

    const pack = expectPack11(res);
    expect(pack.isGlobalPack).toBe(false);
    expect(pack.currency).toBe('VND');
    expect(pack.truncated).toBe(false);

    // Offboarding: strictly 1 disclosed exit; undisclosed exit and sensitive journey excluded.
    expect(pack.offboarding.employeeCount).toBe(1);
    expect(pack.offboarding.blockedCount).toBe(1);
    expect(pack.offboarding.readyCount).toBe(0);
    expect(pack.offboarding.erasedExcludedCount).toBe(0);
    expect(pack.offboarding.settlementSuppressed).toBe(true);
    expect(pack.offboarding.estimatedFinalPayNet).toBeNull();
    expect(pack.offboarding.pendingTasksCount).toBe(1);
    expect(pack.offboarding.pendingExitJourneyItemsCount).toBe(1);
    expect(pack.offboarding.openSalaryAdvancesCount).toBe(1);
    expect(pack.offboarding.unconfirmedTimesheetsCount).toBe(0);
    expect(pack.offboarding.unsyncedSettlementCount).toBe(0);
    expect(pack.offboarding.cert03EligibleCount).toBe(1);
    expect(pack.offboarding.d02NeedsInsuranceNoCount).toBe(1);

    // Staff expenses: submitted solo -> suppressed; totalActive -> complementarily suppressed;
    // approvedUnsettled k=2 -> visible; erased and cross-LE claims excluded from duplicate pool.
    expect(pack.staffExpenses.erasedExcludedCount).toBe(1);
    expect(pack.staffExpenses.missingVatAboveThresholdCount).toBe(1);
    expect(pack.staffExpenses.duplicateFlaggedCount).toBe(2);
    expect(pack.staffExpenses.invoiceTupleDuplicateCount).toBe(2);
    expect(pack.staffExpenses.vendorTupleDuplicateCount).toBe(2);
    expect(pack.staffExpenses.softCapsSuppressed).toBe(false);
    expect(pack.staffExpenses.softCapAlertCount).toBe(1);
    expect(pack.staffExpenses.softCapExceededCount).toBe(1);
    expect(pack.staffExpenses.buckets.submitted).toEqual({
      claimCount: 1,
      employeeCount: 1,
      suppressed: true,
      amount: null,
    });
    expect(pack.staffExpenses.buckets.approvedUnsettled).toEqual({
      claimCount: 2,
      employeeCount: 2,
      suppressed: false,
      amount: '1600000',
    });
    expect(pack.staffExpenses.buckets.totalActive).toEqual({
      claimCount: 3,
      employeeCount: 3,
      suppressed: true,
      amount: null,
    });

    // Sales commissions: draftClawback solo -> suppressed; approvedUnsynced & totalApproved k=2 -> visible.
    expect(pack.salesCommissions.erasedExcludedCount).toBe(1);
    expect(pack.salesCommissions.rejectedCount).toBe(1);
    expect(pack.salesCommissions.cancelledCount).toBe(1);
    expect(pack.salesCommissions.clawbackDraftCount).toBe(1);
    expect(pack.salesCommissions.clawbackApprovedCount).toBe(0);
    expect(pack.salesCommissions.buckets.draftClawback).toEqual({
      lineCount: 1,
      employeeCount: 1,
      suppressed: true,
      amount: null,
    });
    expect(pack.salesCommissions.buckets.approvedUnsynced).toEqual({
      lineCount: 2,
      employeeCount: 2,
      suppressed: false,
      amount: '7000000',
    });
    expect(pack.salesCommissions.buckets.totalApproved).toEqual({
      lineCount: 2,
      employeeCount: 2,
      suppressed: false,
      amount: '7000000',
    });

    // Draft task counts must not double-count blocked offboarding items or exceeded soft caps.
    expect(res.draftTasks.find((t) => t.key === 'offboarding.settlement_review')?.count).toBe(1);
    expect(res.draftTasks.find((t) => t.key === 'staff_expenses.review')?.count).toBe(7);
    expect(res.draftTasks.find((t) => t.key === 'sales_commissions.review')?.count).toBe(3);

    // Zero side-effects on DB row statuses.
    const claimStatuses = (
      await adminPool.query<{ id: string; status: string }>(
        `SELECT id, status FROM ludy_hr.staff_expense_claim WHERE org_id = $1 AND legal_entity_id = $2`,
        [orgId, entityId],
      )
    ).rows;
    expect(claimStatuses.find((r) => r.id === claimSubId)?.status).toBe('submitted');
    const commStatuses = (
      await adminPool.query<{ id: string; status: string }>(
        `SELECT id, status FROM ludy_hr.commission_statement_line WHERE org_id = $1 AND legal_entity_id = $2`,
        [orgId, entityId],
      )
    ).rows;
    expect(commStatuses.find((r) => r.id === commDraftClawbackId)?.status).toBe('draft');

    // Historical month matching eExitErased's retention-compliant ended_on ('2010-01-01')
    // directly exercises offboarding's erased_at IS NULL exclusion branch.
    const resErasedWindow = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'offboarding_expenses_and_commission_pack', month: '2010-01', legalEntityId: entityId },
      { actor: asUser(adminA), orgId, idempotencyKey: `inv-p11-er-${randomUUID().slice(0, 8)}` },
    );
    const packErasedWindow = expectPack11(resErasedWindow);
    expect(packErasedWindow.offboarding.employeeCount).toBe(0);
    expect(packErasedWindow.offboarding.erasedExcludedCount).toBe(1);
    assertNoSecrets(
      resErasedWindow,
      ['Erased Exit 14411', eExitErased],
      'Case 1 historical offboarding erased_at IS NULL',
    );
  }, 60_000);

  it('Case 2: suppresses offboarding.estimatedFinalPayNet when nonZeroContributors === 1 across 2 exits, un-suppresses at 2, and stages generic zero-count EN task', async () => {
    // 2a: 2 disclosed exits, only 1 has non-zero net -> settlementSuppressed = true.
    const orgSup = await createCaseOrg('Inv Pack11 Offboarding 1NZ Org');
    const l1 = randomUUID();
    const l2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, ended_on, created_by)
       VALUES
         ($1, $2, $4, 'Leaver One 14411', 'ended', '2026-10-10'::date, $5),
         ($1, $3, $4, 'Leaver Two 14411', 'ended', '2026-10-12'::date, $5)`,
      [orgSup.orgId, l1, l2, orgSup.entityId, orgSup.caseOwner],
    );
    await seedDraftRunWithPayLines(orgSup.orgId, orgSup.entityId, orgSup.caseOwner, MONTH, [
      { employeeId: l1, net: '15000000.00' },
      { employeeId: l2, net: '0.00' },
    ]);

    const resSup = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'offboarding_expenses_and_commission_pack',
        month: MONTH,
        stageTasks: true,
        language: 'en',
      },
      {
        actor: asUser(orgSup.caseOwner),
        orgId: orgSup.orgId,
        idempotencyKey: `inv-p11-c2a-${randomUUID().slice(0, 8)}`,
      },
    );
    const packSup = expectPack11(resSup);
    expect(packSup.offboarding.employeeCount).toBe(2);
    expect(packSup.offboarding.settlementSuppressed).toBe(true);
    expect(packSup.offboarding.estimatedFinalPayNet).toBeNull();
    assertNoSecrets(resSup, ['15000000', 'Leaver One 14411', 'Leaver Two 14411'], 'Case 2a 1-nonzero exit');

    expect(resSup.stagedTaskIds).toHaveLength(1);
    const taskRowEn = (
      await adminPool.query<{ title: string; description: string; assignee_position_id: string | null }>(
        `SELECT title, description, assignee_position_id FROM ludy_kernel.task WHERE org_id = $1 AND id = $2`,
        [orgSup.orgId, resSup.stagedTaskIds[0]!],
      )
    ).rows[0]!;
    expect(taskRowEn.assignee_position_id).toBeNull();
    expect(taskRowEn.title).not.toMatch(/\d/);
    expect(taskRowEn.description).not.toMatch(/\d/);
    assertNoSecrets(
      taskRowEn,
      ['Leaver One 14411', 'Leaver Two 14411', '15000000'],
      'Case 2a staged EN task',
    );

    // 2b: 2 disclosed exits, both with non-zero net -> settlementSuppressed = false, exact sum.
    const orgOpen = await createCaseOrg('Inv Pack11 Offboarding 2NZ Org');
    const o1 = randomUUID();
    const o2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, ended_on, created_by)
       VALUES
         ($1, $2, $4, 'Leaver Open 1', 'ended', '2026-10-10'::date, $5),
         ($1, $3, $4, 'Leaver Open 2', 'ended', '2026-10-12'::date, $5)`,
      [orgOpen.orgId, o1, o2, orgOpen.entityId, orgOpen.caseOwner],
    );
    await seedDraftRunWithPayLines(orgOpen.orgId, orgOpen.entityId, orgOpen.caseOwner, MONTH, [
      { employeeId: o1, net: '15000000.00' },
      { employeeId: o2, net: '8000000.00' },
    ]);

    const resOpen = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'offboarding_expenses_and_commission_pack', month: MONTH },
      {
        actor: asUser(orgOpen.caseOwner),
        orgId: orgOpen.orgId,
        idempotencyKey: `inv-p11-c2b-${randomUUID().slice(0, 8)}`,
      },
    );
    const packOpen = expectPack11(resOpen);
    expect(packOpen.offboarding.employeeCount).toBe(2);
    expect(packOpen.offboarding.settlementSuppressed).toBe(false);
    expect(packOpen.offboarding.estimatedFinalPayNet).toBe('23000000');
  }, 60_000);

  it('Case 3: enforces staffExpenses softCapsSuppressed (ignoring erased employees), approvedSettled complementary suppression, and receipt_sha256 / vendor_tuple duplicate isolation', async () => {
    // 3a: Branch soft cap with 1 live employee + 1 erased employee -> softCapsSuppressed = true.
    // Also test receipt_sha256 duplicate against erased employee does NOT flag live claim.
    const orgSc = await createCaseOrg('Inv Pack11 SoftCap Org');
    const locId = randomUUID();
    const s1 = randomUUID();
    const s2 = randomUUID();
    const sErased = randomUUID();
    const secretSha = 'a1b2c3d4'.repeat(8);
    const receiptFilename = 'expense-receipt-14411.pdf';
    const secretVendor3 = 'Secret Vendor Three 14411';

    await adminPool.query(
      `INSERT INTO ludy_hr.work_location (org_id, id, legal_entity_id, name, code, created_by)
       VALUES ($1, $2, $3, 'Branch Hanoi 14411', 'HN14411', $4)`,
      [orgSc.orgId, locId, orgSc.entityId, orgSc.caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, ended_on, erased_at, created_by)
       VALUES
         ($1, $2, $5, 'Staff SC 1', 'active', NULL, NULL, $6),
         ($1, $3, $5, 'Staff SC 2', 'active', NULL, NULL, $6),
         ($1, $4, $5, 'Staff SC Erased', 'ended', '2010-01-01'::date, pg_catalog.now(), $6)`,
      [orgSc.orgId, s1, s2, sErased, orgSc.entityId, orgSc.caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.staff_expense_policy
         (org_id, id, legal_entity_id, work_location_id, category, monthly_soft_cap_vnd, vat_invoice_threshold_vnd, require_receipt, active, created_by)
       VALUES ($1, $2, $3, $4, 'delivery_courier', 1000000, 200000, false, true, $5)`,
      [orgSc.orgId, randomUUID(), orgSc.entityId, locId, orgSc.caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.staff_expense_claim
         (org_id, id, legal_entity_id, work_location_id, employee_id, category, expense_on, amount, vendor_name, invoice_number, has_vat_invoice,
          receipt_filename, receipt_mime_type, receipt_size_bytes, receipt_sha256, status, created_by)
       VALUES
         ($1, $2, $4, $5, $6, 'delivery_courier', '2026-10-05'::date, 950000, $8, NULL, true, $9, 'application/pdf', 12345, $10, 'submitted', $11),
         ($1, $3, $4, $5, $7, 'delivery_courier', '2026-10-05'::date, 950000, $8, NULL, true, $9, 'application/pdf', 12345, $10, 'submitted', $11)`,
      [
        orgSc.orgId,
        randomUUID(),
        randomUUID(),
        orgSc.entityId,
        locId,
        s1,
        sErased,
        secretVendor3,
        receiptFilename,
        secretSha,
        orgSc.caseOwner,
      ],
    );

    const resSc1 = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'offboarding_expenses_and_commission_pack', month: MONTH },
      {
        actor: asUser(orgSc.caseOwner),
        orgId: orgSc.orgId,
        idempotencyKey: `inv-p11-c3a-${randomUUID().slice(0, 8)}`,
      },
    );
    const packSc1 = expectPack11(resSc1);
    expect(packSc1.staffExpenses.erasedExcludedCount).toBe(1);
    expect(packSc1.staffExpenses.softCapsSuppressed).toBe(true);
    expect(packSc1.staffExpenses.softCapAlertCount).toBe(0);
    expect(packSc1.staffExpenses.softCapExceededCount).toBe(0);
    expect(packSc1.staffExpenses.duplicateFlaggedCount).toBe(0);
    expect(packSc1.staffExpenses.receiptShaDuplicateCount).toBe(0);
    expect(packSc1.staffExpenses.vendorTupleDuplicateCount).toBe(0);
    assertNoSecrets(resSc1, [secretSha, receiptFilename, secretVendor3, '950000'], 'Case 3a solo soft-cap');

    // Add second live employee claim with matching receipt_sha256 and vendor tuple ->
    // soft cap un-suppresses (alert=1, exceeded=1) and duplicate counts reflect strictly the 2 live claims.
    await adminPool.query(
      `INSERT INTO ludy_hr.staff_expense_claim
         (org_id, id, legal_entity_id, work_location_id, employee_id, category, expense_on, amount, vendor_name, invoice_number, has_vat_invoice,
          receipt_filename, receipt_mime_type, receipt_size_bytes, receipt_sha256, status, created_by)
       VALUES
         ($1, $2, $3, $4, $5, 'delivery_courier', '2026-10-05'::date, 950000, $6, NULL, true, $7, 'application/pdf', 12345, $8, 'submitted', $9)`,
      [
        orgSc.orgId,
        randomUUID(),
        orgSc.entityId,
        locId,
        s2,
        secretVendor3,
        receiptFilename,
        secretSha,
        orgSc.caseOwner,
      ],
    );
    const resSc2 = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'offboarding_expenses_and_commission_pack', month: MONTH },
      {
        actor: asUser(orgSc.caseOwner),
        orgId: orgSc.orgId,
        idempotencyKey: `inv-p11-c3b-${randomUUID().slice(0, 8)}`,
      },
    );
    const packSc2 = expectPack11(resSc2);
    expect(packSc2.staffExpenses.softCapsSuppressed).toBe(false);
    expect(packSc2.staffExpenses.softCapAlertCount).toBe(1);
    expect(packSc2.staffExpenses.softCapExceededCount).toBe(1);
    expect(packSc2.staffExpenses.duplicateFlaggedCount).toBe(2);
    expect(packSc2.staffExpenses.receiptShaDuplicateCount).toBe(2);
    expect(packSc2.staffExpenses.vendorTupleDuplicateCount).toBe(2);
    expect(packSc2.staffExpenses.invoiceTupleDuplicateCount).toBe(0);
    assertNoSecrets(resSc2, [secretSha, receiptFilename, secretVendor3], 'Case 3b sha/vendor dup');

    // 3c: Complementary suppression with approvedSettled (k=1) + draft (k=2) -> totalActive suppressed.
    const orgSettle = await createCaseOrg('Inv Pack11 Settled Comp Org');
    const st1 = randomUUID();
    const st2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $4, 'Settled Staff 1', 'active', $5),
         ($1, $3, $4, 'Settled Staff 2', 'active', $5)`,
      [orgSettle.orgId, st1, st2, orgSettle.entityId, orgSettle.caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.staff_expense_claim
         (org_id, id, legal_entity_id, employee_id, category, expense_on, amount, has_vat_invoice,
          status, settlement_mode, settlement_month, settled_at, created_by)
       VALUES
         ($1, $2, $5, $6, 'utilities_other', '2026-10-02'::date, 400000, true, 'draft', NULL, NULL, NULL, $8),
         ($1, $3, $5, $7, 'utilities_other', '2026-10-03'::date, 600000, true, 'draft', NULL, NULL, NULL, $8),
         ($1, $4, $5, $6, 'utilities_other', '2026-10-04'::date, 777000, true, 'approved', 'payroll_reimbursement', $9, pg_catalog.now(), $8)`,
      [
        orgSettle.orgId,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        orgSettle.entityId,
        st1,
        st2,
        orgSettle.caseOwner,
        MONTH,
      ],
    );
    const resSettle = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'offboarding_expenses_and_commission_pack', month: MONTH },
      {
        actor: asUser(orgSettle.caseOwner),
        orgId: orgSettle.orgId,
        idempotencyKey: `inv-p11-c3c-${randomUUID().slice(0, 8)}`,
      },
    );
    const packSettle = expectPack11(resSettle);
    expect(packSettle.staffExpenses.buckets.draft).toEqual({
      claimCount: 2,
      employeeCount: 2,
      suppressed: false,
      amount: '1000000',
    });
    expect(packSettle.staffExpenses.buckets.approvedSettled).toEqual({
      claimCount: 1,
      employeeCount: 1,
      suppressed: true,
      amount: null,
    });
    expect(packSettle.staffExpenses.buckets.totalActive).toEqual({
      claimCount: 3,
      employeeCount: 2,
      suppressed: true,
      amount: null,
    });
    assertNoSecrets(resSettle, ['777000', '1777000'], 'Case 3c settled complement');

    // 3d: Single employee with claims across draft + submitted -> totalActive, draft, and submitted
    // are all directly suppressed (employeeCount === 1). Note: PostgreSQL CHECK (amount > 0) on
    // ludy_hr.staff_expense_claim prevents seeding a 0-amount peer row, so neither
    // nonZeroContributors === 1 nor the totalExpDirect -> sub-bucket cascade is reachable separately
    // from sub-bucket employeeCount === 1 via real schema rows (#14421).
    const orgSingleTot = await createCaseOrg('Inv Pack11 Staff Total Direct Org');
    const soloEmp = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES ($1, $2, $3, 'Solo Active Staff 14421', 'active', $4)`,
      [orgSingleTot.orgId, soloEmp, orgSingleTot.entityId, orgSingleTot.caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.staff_expense_claim
         (org_id, id, legal_entity_id, employee_id, category, expense_on, amount, has_vat_invoice, status, created_by)
       VALUES
         ($1, $2, $4, $5, 'utilities_other', '2026-10-06'::date, 180000, true, 'draft', $6),
         ($1, $3, $4, $5, 'utilities_other', '2026-10-07'::date, 220000, true, 'submitted', $6)`,
      [orgSingleTot.orgId, randomUUID(), randomUUID(), orgSingleTot.entityId, soloEmp, orgSingleTot.caseOwner],
    );
    const resSingleTot = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'offboarding_expenses_and_commission_pack', month: MONTH },
      {
        actor: asUser(orgSingleTot.caseOwner),
        orgId: orgSingleTot.orgId,
        idempotencyKey: `inv-p11-c3d-${randomUUID().slice(0, 8)}`,
      },
    );
    const packSingleTot = expectPack11(resSingleTot);
    expect(packSingleTot.staffExpenses.buckets.draft).toEqual({
      claimCount: 1,
      employeeCount: 1,
      suppressed: true,
      amount: null,
    });
    expect(packSingleTot.staffExpenses.buckets.submitted).toEqual({
      claimCount: 1,
      employeeCount: 1,
      suppressed: true,
      amount: null,
    });
    expect(packSingleTot.staffExpenses.buckets.totalActive).toEqual({
      claimCount: 2,
      employeeCount: 1,
      suppressed: true,
      amount: null,
    });
    assertNoSecrets(
      resSingleTot,
      ['Solo Active Staff 14421', '180000', '220000', '400000', soloEmp],
      'Case 3d single-employee active bucket suppression',
    );
  }, 60_000);

  it('Case 4: enforces salesCommissions nonZeroNetContributors === 1 totalApproved cascade and nonZeroLineContributors === 1 complementary suppression', async () => {
    // 4a: 3 employees where both approvedSynced (k=3) and approvedUnsynced (k=2) are non-suppressed
    // on their own, but clawbacks cancel c1 and c2 in totalApproved leaving nonZeroNetContributors === 1.
    // -> totalApproved directly suppressed, cascading complementary suppression to BOTH sub-buckets.
    // draftCommission mixes line_kind = 'commission' (c1) and 'adjustment' (c2), so dropping
    // 'adjustment' from any SQL clause fails lineCount, employeeCount, suppression, or sum (#14421).
    const orgNet = await createCaseOrg('Inv Pack11 Comm Net Cascade Org');
    const c1 = randomUUID();
    const c2 = randomUUID();
    const c3 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $5, 'Comm Net 1', 'active', $6),
         ($1, $3, $5, 'Comm Net 2', 'active', $6),
         ($1, $4, $5, 'Comm Net 3', 'active', $6)`,
      [orgNet.orgId, c1, c2, c3, orgNet.entityId, orgNet.caseOwner],
    );
    const runId = await seedDraftRunWithPayLines(orgNet.orgId, orgNet.entityId, orgNet.caseOwner, MONTH, []);
    await adminPool.query(
      `INSERT INTO ludy_hr.commission_statement_line
         (org_id, id, legal_entity_id, period_month, employee_id, line_kind, source_kind, settlement_state,
          split_pct, eligible_revenue_vnd, effective_rate_pct, commission_amount_vnd, status,
          reviewed_by, reviewed_at, payroll_run_id, synced_at, created_by)
       VALUES
         ($1, $2, $9, $13, $10, 'commission', 'manual_batch', 'manual', 100, 40000000, 10, 4000000, 'approved', $14, pg_catalog.now(), $15, pg_catalog.now(), $14),
         ($1, $3, $9, $13, $11, 'commission', 'manual_batch', 'manual', 100, 60000000, 10, 6000000, 'approved', $14, pg_catalog.now(), $15, pg_catalog.now(), $14),
         ($1, $4, $9, $13, $12, 'commission', 'manual_batch', 'manual', 100, 50000000, 10, 5000000, 'approved', $14, pg_catalog.now(), $15, pg_catalog.now(), $14),
         ($1, $5, $9, $13, $10, 'clawback', 'manual_batch', 'manual', 100, 0, 0, -4000000, 'approved', $14, pg_catalog.now(), NULL, NULL, $14),
         ($1, $6, $9, $13, $11, 'clawback', 'manual_batch', 'manual', 100, 0, 0, -6000000, 'approved', $14, pg_catalog.now(), NULL, NULL, $14),
         ($1, $7, $9, $13, $10, 'commission', 'manual_batch', 'manual', 100, 12000000, 10, 1200000, 'draft', NULL, NULL, NULL, NULL, $14),
         ($1, $8, $9, $13, $11, 'adjustment', 'manual_batch', 'manual', 100, 0, 0, 350000, 'draft', NULL, NULL, NULL, NULL, $14)`,
      [
        orgNet.orgId,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        orgNet.entityId,
        c1,
        c2,
        c3,
        MONTH,
        orgNet.caseOwner,
        runId,
      ],
    );
    const resNet = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'offboarding_expenses_and_commission_pack', month: MONTH },
      {
        actor: asUser(orgNet.caseOwner),
        orgId: orgNet.orgId,
        idempotencyKey: `inv-p11-c4a-${randomUUID().slice(0, 8)}`,
      },
    );
    const packNet = expectPack11(resNet);
    expect(packNet.salesCommissions.clawbackApprovedCount).toBe(2);
    expect(packNet.salesCommissions.buckets.approvedSynced).toEqual({
      lineCount: 3,
      employeeCount: 3,
      suppressed: true,
      amount: null,
    });
    expect(packNet.salesCommissions.buckets.approvedUnsynced).toEqual({
      lineCount: 2,
      employeeCount: 2,
      suppressed: true,
      amount: null,
    });
    expect(packNet.salesCommissions.buckets.totalApproved).toEqual({
      lineCount: 5,
      employeeCount: 3,
      suppressed: true,
      amount: null,
    });
    expect(packNet.salesCommissions.buckets.draftCommission).toEqual({
      lineCount: 2,
      employeeCount: 2,
      suppressed: false,
      amount: '1550000',
    });
    assertNoSecrets(
      resNet,
      ['4000000', '6000000', '5000000', '15000000', '10000000', '1200000', '350000'],
      'Case 4a net contributor cascade',
    );

    // 4b: 2 employees in approvedSynced where only 1 has non-zero commission_amount_vnd ->
    // nonZeroLineContributors === 1 suppresses approvedSynced and complementarily suppresses totalApproved.
    const orgLine = await createCaseOrg('Inv Pack11 Comm Line NZ Org');
    const l1 = randomUUID();
    const l2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $4, 'Comm Line 1', 'active', $5),
         ($1, $3, $4, 'Comm Line 2', 'active', $5)`,
      [orgLine.orgId, l1, l2, orgLine.entityId, orgLine.caseOwner],
    );
    const runLineId = await seedDraftRunWithPayLines(
      orgLine.orgId,
      orgLine.entityId,
      orgLine.caseOwner,
      MONTH,
      [],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.commission_statement_line
         (org_id, id, legal_entity_id, period_month, employee_id, line_kind, source_kind, settlement_state,
          split_pct, eligible_revenue_vnd, effective_rate_pct, commission_amount_vnd, status,
          reviewed_by, reviewed_at, payroll_run_id, synced_at, created_by)
       VALUES
         ($1, $2, $6, $9, $7, 'commission', 'manual_batch', 'manual', 100, 22000000, 10, 2200000, 'approved', $10, pg_catalog.now(), $11, pg_catalog.now(), $10),
         ($1, $3, $6, $9, $8, 'commission', 'manual_batch', 'manual', 100, 0, 0, 0, 'approved', $10, pg_catalog.now(), $11, pg_catalog.now(), $10),
         ($1, $4, $6, $9, $7, 'commission', 'manual_batch', 'manual', 100, 31000000, 10, 3100000, 'approved', $10, pg_catalog.now(), NULL, NULL, $10),
         ($1, $5, $6, $9, $8, 'commission', 'manual_batch', 'manual', 100, 32000000, 10, 3200000, 'approved', $10, pg_catalog.now(), NULL, NULL, $10)`,
      [
        orgLine.orgId,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        orgLine.entityId,
        l1,
        l2,
        MONTH,
        orgLine.caseOwner,
        runLineId,
      ],
    );
    const resLine = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'offboarding_expenses_and_commission_pack', month: MONTH },
      {
        actor: asUser(orgLine.caseOwner),
        orgId: orgLine.orgId,
        idempotencyKey: `inv-p11-c4b-${randomUUID().slice(0, 8)}`,
      },
    );
    const packLine = expectPack11(resLine);
    expect(packLine.salesCommissions.buckets.approvedSynced).toEqual({
      lineCount: 2,
      employeeCount: 2,
      suppressed: true,
      amount: null,
    });
    expect(packLine.salesCommissions.buckets.approvedUnsynced).toEqual({
      lineCount: 2,
      employeeCount: 2,
      suppressed: false,
      amount: '6300000',
    });
    expect(packLine.salesCommissions.buckets.totalApproved).toEqual({
      lineCount: 4,
      employeeCount: 2,
      suppressed: true,
      amount: null,
    });
    assertNoSecrets(resLine, ['2200000', '8500000'], 'Case 4b zero-amount peer suppression');

    // 4c: Isolate nonZeroLineContributors === 1 with nonZeroNetContributors === 0:
    // k1 has synced +2200000 commission + -2200000 clawback (net = 0); k2 has synced 0 commission (net = 0).
    // -> Only nonZeroLineContributors === 1 triggers direct suppression on approvedSynced and totalApproved.
    const orgLineOnly = await createCaseOrg('Inv Pack11 Comm LineOnly NZ Org');
    const k1 = randomUUID();
    const k2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $4, 'Comm LineOnly 1', 'active', $5),
         ($1, $3, $4, 'Comm LineOnly 2', 'active', $5)`,
      [orgLineOnly.orgId, k1, k2, orgLineOnly.entityId, orgLineOnly.caseOwner],
    );
    const runLineOnlyId = await seedDraftRunWithPayLines(
      orgLineOnly.orgId,
      orgLineOnly.entityId,
      orgLineOnly.caseOwner,
      MONTH,
      [],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.commission_statement_line
         (org_id, id, legal_entity_id, period_month, employee_id, line_kind, source_kind, settlement_state,
          split_pct, eligible_revenue_vnd, effective_rate_pct, commission_amount_vnd, status,
          reviewed_by, reviewed_at, payroll_run_id, synced_at, created_by)
       VALUES
         ($1, $2, $5, $8, $6, 'commission', 'manual_batch', 'manual', 100, 22000000, 10, 2200000, 'approved', $9, pg_catalog.now(), $10, pg_catalog.now(), $9),
         ($1, $3, $5, $8, $6, 'clawback', 'manual_batch', 'manual', 100, 0, 0, -2200000, 'approved', $9, pg_catalog.now(), $10, pg_catalog.now(), $9),
         ($1, $4, $5, $8, $7, 'commission', 'manual_batch', 'manual', 100, 0, 0, 0, 'approved', $9, pg_catalog.now(), $10, pg_catalog.now(), $9)`,
      [
        orgLineOnly.orgId,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        orgLineOnly.entityId,
        k1,
        k2,
        MONTH,
        orgLineOnly.caseOwner,
        runLineOnlyId,
      ],
    );
    const resLineOnly = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'offboarding_expenses_and_commission_pack', month: MONTH },
      {
        actor: asUser(orgLineOnly.caseOwner),
        orgId: orgLineOnly.orgId,
        idempotencyKey: `inv-p11-c4c-${randomUUID().slice(0, 8)}`,
      },
    );
    const packLineOnly = expectPack11(resLineOnly);
    expect(packLineOnly.salesCommissions.buckets.approvedSynced).toEqual({
      lineCount: 3,
      employeeCount: 2,
      suppressed: true,
      amount: null,
    });
    expect(packLineOnly.salesCommissions.buckets.totalApproved).toEqual({
      lineCount: 3,
      employeeCount: 2,
      suppressed: true,
      amount: null,
    });
    assertNoSecrets(resLineOnly, ['2200000'], 'Case 4c nonZeroLineContributors-only suppression');
  }, 60_000);

  it('Case 5: preserves global-pack offboarding readiness parity, USD staffExpenses formatting, and VND salesCommissions formatting', async () => {
    const { orgId, entityId, caseOwner } = await createCaseOrg('Inv Pack11 Global Org');
    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET localization_pack = 'global', base_currency = 'USD' WHERE org_id = $1`,
      [orgId],
    );
    const usdEmp1 = randomUUID();
    const usdEmp2 = randomUUID();
    const usdLeaver = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, ended_on, created_by)
       VALUES
         ($1, $2, $5, 'USD Staff 1 14411', 'active', NULL, $6),
         ($1, $3, $5, 'USD Staff 2 14411', 'active', NULL, $6),
         ($1, $4, $5, 'USD Leaver 14411', 'ended', '2026-10-15'::date, $6)`,
      [orgId, usdEmp1, usdEmp2, usdLeaver, entityId, caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, created_by)
       VALUES ($1, $2, $3, $4, '2025-01-01'::date, 'indefinite', 'I', 3141592.00, $5)`,
      [orgId, randomUUID(), entityId, usdLeaver, caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_leave_entry
         (org_id, id, legal_entity_id, employee_id, month, kind, days, approved, created_by)
       VALUES ($1, $2, $3, $4, $5, 'annual_leave', 12, true, $6)`,
      [orgId, randomUUID(), entityId, usdLeaver, MONTH, caseOwner],
    );
    await seedDraftRunWithPayLines(orgId, entityId, caseOwner, MONTH, [
      { employeeId: usdLeaver, net: '3141592.00' },
    ]);
    // Set VAT threshold below both USD claims (12.50 and 7.25) so global mode non-vacuously proves !isGlobalPack skips VAT checks.
    await adminPool.query(
      `INSERT INTO ludy_hr.staff_expense_policy
         (org_id, id, legal_entity_id, work_location_id, category, monthly_soft_cap_vnd, vat_invoice_threshold_vnd, require_receipt, active, created_by)
       VALUES ($1, $2, $3, NULL, 'transport_grab', NULL, 5, false, true, $4)`,
      [orgId, randomUUID(), entityId, caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.staff_expense_claim
         (org_id, id, legal_entity_id, employee_id, category, expense_on, amount, has_vat_invoice, status, created_by)
       VALUES
         ($1, $2, $4, $5, 'transport_grab', '2026-10-10'::date, 12.50, false, 'submitted', $7),
         ($1, $3, $4, $6, 'transport_grab', '2026-10-11'::date, 7.25, false, 'submitted', $7)`,
      [orgId, randomUUID(), randomUUID(), entityId, usdEmp1, usdEmp2, caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.commission_statement_line
         (org_id, id, legal_entity_id, period_month, employee_id, line_kind, source_kind, settlement_state,
          split_pct, eligible_revenue_vnd, effective_rate_pct, commission_amount_vnd, status, reviewed_by, reviewed_at, created_by)
       VALUES
         ($1, $2, $4, $7, $5, 'commission', 'manual_batch', 'manual', 100, 30000000, 10, 3000000, 'approved', $8, pg_catalog.now(), $8),
         ($1, $3, $4, $7, $6, 'commission', 'manual_batch', 'manual', 100, 40000000, 10, 4000000, 'approved', $8, pg_catalog.now(), $8)`,
      [orgId, randomUUID(), randomUUID(), entityId, usdEmp1, usdEmp2, MONTH, caseOwner],
    );

    const resGlobal = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'offboarding_expenses_and_commission_pack', month: MONTH },
      {
        actor: asUser(caseOwner),
        orgId,
        idempotencyKey: `inv-p11-glob-${randomUUID().slice(0, 8)}`,
      },
    );
    const pack = expectPack11(resGlobal);
    expect(pack.isGlobalPack).toBe(true);
    expect(pack.currency).toBe('USD');
    expect(pack.offboarding.employeeCount).toBe(1);
    expect(pack.offboarding.readyCount).toBe(1);
    expect(pack.offboarding.blockedCount).toBe(0);
    expect(pack.offboarding.unsyncedSettlementCount).toBe(0);
    expect(pack.offboarding.settlementSuppressed).toBe(true);
    expect(pack.offboarding.estimatedFinalPayNet).toBeNull();
    expect(pack.offboarding.cert03IssuedCount).toBe(0);
    expect(pack.offboarding.cert03EligibleCount).toBe(0);
    expect(pack.offboarding.cert03MissingTaxCodeCount).toBe(0);
    expect(pack.offboarding.d02ReadyCount).toBe(0);
    expect(pack.offboarding.d02NeedsInsuranceNoCount).toBe(0);
    expect(pack.offboarding.d02ReportedCount).toBe(0);
    expect(pack.staffExpenses.buckets.submitted.amount).toBe('19.75');
    expect(pack.staffExpenses.missingVatAboveThresholdCount).toBe(0);
    expect(pack.salesCommissions.buckets.totalApproved.amount).toBe('7000000');
    assertNoSecrets(resGlobal, ['3141592', 'USD Staff 1 14411', 'USD Staff 2 14411', 'USD Leaver 14411'], 'Case 5 global mode');
  }, 60_000);

  it('Case 6: denies member, viewer, cross-admin, NULL owner, company/member MCP, member_vy, cross-org entity, and isolates same-org entities', async () => {
    const { orgId } = await createOrg(rt, asUser(owner), 'Inv Pack11 RBAC Org');
    const { orgId: otherOrgId } = await createOrg(rt, asUser(otherOwner), 'Inv Pack11 Other Org');
    const entityA1 = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;
    const entityA2 = randomUUID();
    const otherEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [otherOrgId],
      )
    ).rows[0]!.id;

    const companyGrantId = randomUUID();
    const memberGrantId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, is_default, created_by)
       VALUES ($1, $2, 'Inv Pack11 Branch 2', false, $3)`,
      [orgId, entityA2, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'admin'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
      [orgId, adminA, adminB, member, viewer],
    );
    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1`,
      [orgId],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
       VALUES ($1, $2, $3, $4, 'Vy MCP', 'client.example.com', ARRAY['ludy.read'], $5, pg_catalog.now(), pg_catalog.now() + interval '30 days', $3, 'company')`,
      [orgId, companyGrantId, owner, `client-${companyGrantId}`, `oauth-${companyGrantId}`],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Member MCP', 'client.example.com', ARRAY['ludy.read'], $5, pg_catalog.now(), pg_catalog.now() + interval '30 days', $3, 'member', $3)`,
      [orgId, memberGrantId, owner, `client-${memberGrantId}`, `oauth-${memberGrantId}`],
    );

    // Non-admin roles
    await expectRefused(
      rt.query(HR_VY_OPS_READINESS_QUERY, {}, { actor: asUser(member), orgId }),
      403,
    );
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'offboarding_expenses_and_commission_pack', month: MONTH },
        { actor: asUser(member), orgId, idempotencyKey: `inv-p11-mem-${randomUUID().slice(0, 8)}` },
      ),
      403,
    );
    await expectRefused(
      rt.query(HR_VY_OPS_READINESS_QUERY, {}, { actor: asUser(viewer), orgId }),
      403,
    );
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'offboarding_expenses_and_commission_pack', month: MONTH },
        { actor: asUser(viewer), orgId, idempotencyKey: `inv-p11-vw-${randomUUID().slice(0, 8)}` },
      ),
      403,
    );

    // Cross-admin (403) and NULL owner (409) matching hr_operations_pulse semantics
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        {
          kind: 'offboarding_expenses_and_commission_pack',
          month: MONTH,
          expectedOwnerUserId: adminA,
        },
        { actor: asUser(adminB), orgId, idempotencyKey: `inv-p11-xa-${randomUUID().slice(0, 8)}` },
      ),
      403,
      'FORBIDDEN',
    );
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        {
          kind: 'offboarding_expenses_and_commission_pack',
          month: MONTH,
          expectedOwnerUserId: null,
        },
        { actor: asUser(adminA), orgId, idempotencyKey: `inv-p11-null-${randomUUID().slice(0, 8)}` },
      ),
      409,
      'ROUTINE_OWNER_INELIGIBLE',
    );

    // MCP sealed closed (company + member grants)
    await expectRefused(
      rt.query(HR_VY_OPS_READINESS_QUERY, {}, { actor: companyMcp(owner, companyGrantId), orgId }),
      403,
      'FORBIDDEN',
    );
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'offboarding_expenses_and_commission_pack', month: MONTH },
        {
          actor: companyMcp(owner, companyGrantId),
          orgId,
          idempotencyKey: `inv-p11-cmcp-${randomUUID().slice(0, 8)}`,
        },
      ),
      403,
      'FORBIDDEN',
    );
    await expectRefused(
      rt.query(HR_VY_OPS_READINESS_QUERY, {}, { actor: memberMcp(owner, memberGrantId), orgId }),
      403,
      'FORBIDDEN',
    );
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'offboarding_expenses_and_commission_pack', month: MONTH },
        {
          actor: memberMcp(owner, memberGrantId),
          orgId,
          idempotencyKey: `inv-p11-mmcp-${randomUUID().slice(0, 8)}`,
        },
      ),
      403,
      'FORBIDDEN',
    );

    // Real member_vy sealed closed
    const started = await workerRt.execute<{ agentId: string; runId: string }>(
      'kernel.member_vy.run.start_daily',
      { userId: owner, feature: 'vy.routine_run', subjectId: randomUUID() },
      { actor: { type: 'system', component: 'vy.routines.worker' }, orgId },
    );
    const vyRt = memberVyRuntime(workerRt, orgId, {
      agentId: started.agentId,
      runId: started.runId,
    });
    await expectRefused(vyRt.query(HR_VY_OPS_READINESS_QUERY, {}), 403);
    await expectRefused(
      vyRt.execute(HR_VY_OPS_DISPATCH_COMMAND, {
        kind: 'offboarding_expenses_and_commission_pack',
        month: MONTH,
      }),
      403,
    );

    // Cross-org entity refused cleanly with 404
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        {
          kind: 'offboarding_expenses_and_commission_pack',
          month: MONTH,
          legalEntityId: otherEntityId,
        },
        {
          actor: asUser(owner),
          orgId,
          idempotencyKey: `inv-p11-xorg-${randomUUID().slice(0, 8)}`,
        },
      ),
      404,
      'HR_LEGAL_ENTITY_NOT_FOUND',
    );

    // Same-org multi-entity isolation across offboarding, claims, duplicates, and commissions.
    const eA1 = randomUUID();
    const eA2 = randomUUID();
    const sharedVendor = 'Cross LE Vendor 14411';
    const sharedInvoice = 'INV-CROSS-LE-14411';
    const sharedSha = 'c3d4e5f6'.repeat(8);
    const sharedReceiptFilename = 'cross-le-receipt-14421.pdf';
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, ended_on, created_by)
       VALUES
         ($1, $2, $4, 'Entity A1 Emp 14411', 'active', NULL, $6),
         ($1, $3, $5, 'Entity A2 Exit 14411', 'ended', '2026-10-18'::date, $6)`,
      [orgId, eA1, eA2, entityA1, entityA2, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.staff_expense_claim
         (org_id, id, legal_entity_id, employee_id, category, expense_on, amount, vendor_name, invoice_number, has_vat_invoice,
          receipt_filename, receipt_mime_type, receipt_size_bytes, receipt_sha256, status, created_by)
       VALUES
         ($1, $2, $4, $6, 'transport_grab', '2026-10-10'::date, 250000, $8, $9, true, $10, 'application/pdf', 2048, $11, 'submitted', $12),
         ($1, $3, $5, $7, 'transport_grab', '2026-10-10'::date, 250000, $8, $9, true, $10, 'application/pdf', 2048, $11, 'submitted', $12)`,
      [
        orgId,
        randomUUID(),
        randomUUID(),
        entityA1,
        entityA2,
        eA1,
        eA2,
        sharedVendor,
        sharedInvoice,
        sharedReceiptFilename,
        sharedSha,
        owner,
      ],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.commission_statement_line
         (org_id, id, legal_entity_id, period_month, employee_id, line_kind, source_kind, settlement_state,
          split_pct, eligible_revenue_vnd, effective_rate_pct, commission_amount_vnd, status, created_by)
       VALUES
         ($1, $2, $3, $4, $5, 'commission', 'manual_batch', 'manual', 100, 91000000, 10, 9100000, 'draft', $6)`,
      [orgId, randomUUID(), entityA2, MONTH, eA2, owner],
    );

    const resA1 = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'offboarding_expenses_and_commission_pack', month: MONTH, legalEntityId: entityA1 },
      { actor: asUser(owner), orgId, idempotencyKey: `inv-p11-e1-${randomUUID().slice(0, 8)}` },
    );
    const packA1 = expectPack11(resA1);
    expect(resA1.legalEntityId).toBe(entityA1);
    expect(packA1.offboarding.employeeCount).toBe(0);
    expect(packA1.staffExpenses.buckets.submitted.claimCount).toBe(1);
    expect(packA1.staffExpenses.buckets.submitted.suppressed).toBe(true);
    expect(packA1.staffExpenses.buckets.submitted.amount).toBeNull();
    expect(packA1.staffExpenses.duplicateFlaggedCount).toBe(0);
    expect(packA1.staffExpenses.invoiceTupleDuplicateCount).toBe(0);
    expect(packA1.staffExpenses.receiptShaDuplicateCount).toBe(0);
    expect(packA1.staffExpenses.vendorTupleDuplicateCount).toBe(0);
    expect(packA1.salesCommissions.buckets.draftCommission.lineCount).toBe(0);
    assertNoSecrets(
      resA1,
      [
        'Entity A2 Exit 14411',
        '9100000',
        '250000',
        sharedVendor,
        sharedInvoice,
        sharedSha,
        sharedReceiptFilename,
        eA1,
        eA2,
      ],
      'Case 6 entityA1 isolation',
    );

    const resA2 = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'offboarding_expenses_and_commission_pack', month: MONTH, legalEntityId: entityA2 },
      { actor: asUser(owner), orgId, idempotencyKey: `inv-p11-e2-${randomUUID().slice(0, 8)}` },
    );
    const packA2 = expectPack11(resA2);
    expect(resA2.legalEntityId).toBe(entityA2);
    expect(packA2.offboarding.employeeCount).toBe(1);
    expect(packA2.staffExpenses.buckets.submitted.claimCount).toBe(1);
    expect(packA2.staffExpenses.buckets.submitted.suppressed).toBe(true);
    expect(packA2.staffExpenses.buckets.submitted.amount).toBeNull();
    expect(packA2.staffExpenses.duplicateFlaggedCount).toBe(0);
    expect(packA2.staffExpenses.invoiceTupleDuplicateCount).toBe(0);
    expect(packA2.staffExpenses.receiptShaDuplicateCount).toBe(0);
    expect(packA2.staffExpenses.vendorTupleDuplicateCount).toBe(0);
    expect(packA2.salesCommissions.buckets.draftCommission.lineCount).toBe(1);
    expect(packA2.salesCommissions.buckets.draftCommission.suppressed).toBe(true);
    expect(packA2.salesCommissions.buckets.draftCommission.amount).toBeNull();
    assertNoSecrets(
      resA2,
      [
        'Entity A1 Emp 14411',
        '9100000',
        '250000',
        sharedVendor,
        sharedInvoice,
        sharedSha,
        sharedReceiptFilename,
        eA1,
        eA2,
      ],
      'Case 6 entityA2 isolation',
    );
  }, 60_000);

  it('Case 7: pins loadCrossTableDuplicateInfos tripLeFilter and tripErasedJoin guards against ludy_hr.business_trip_expense (#14421)', async () => {
    const { orgId, entityId: entity1, caseOwner } = await createCaseOrg(
      'Inv Pack11 Trip Dup Isolation Org',
    );
    const entity2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, tax_code, is_default, created_by)
       VALUES ($1, $2, 'Inv Pack11 Trip Second Entity', 'company', '0109998821', false, $3)`,
      [orgId, entity2, caseOwner],
    );

    const eLive = randomUUID();
    const eTripLive = randomUUID();
    const eTripErased = randomUUID();
    const eTripOtherLe = randomUUID();

    const tripErasedVendor = 'Trip Erased Vendor 14421';
    const tripErasedInvoice = 'INV-TRIP-ERASED-14421';
    const tripErasedSha = 'd4e5f6a7'.repeat(8);
    const tripErasedFile = 'trip-erased-14421.pdf';
    const claimErasedFile = 'claim-erased-14421.pdf';

    const tripOtherLeVendor = 'Trip Cross LE Vendor 14421';
    const tripOtherLeInvoice = 'INV-TRIP-XLE-14421';
    const tripOtherLeSha = 'e5f6a7b8'.repeat(8);
    const tripOtherLeFile = 'trip-cross-le-14421.pdf';
    const claimOtherLeFile = 'claim-cross-le-14421.pdf';

    // Insert eTripErased as ended/non-erased first so c_stage6b_insert_guard allows creating the
    // parent business_trip_request, then set erased_at after seeding the trip expense row.
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee
         (org_id, id, legal_entity_id, display_name, status, ended_on, erased_at, created_by)
       VALUES
         ($1, $2, $6, 'Trip Pool Claimer 14421', 'active', NULL, NULL, $8),
         ($1, $3, $6, 'Trip Pool Live Peer 14421', 'active', NULL, NULL, $8),
         ($1, $4, $6, 'Trip Pool Erased Peer 14421', 'ended', '2010-01-01'::date, NULL, $8),
         ($1, $5, $7, 'Trip Pool Other LE Peer 14421', 'active', NULL, NULL, $8)`,
      [orgId, eLive, eTripLive, eTripErased, eTripOtherLe, entity1, entity2, caseOwner],
    );

    const tripErasedReqId = randomUUID();
    const tripOtherLeReqId = randomUUID();
    const tripLiveReqId = randomUUID();
    const tripErasedExpId = randomUUID();
    const tripOtherLeExpId = randomUUID();
    const tripLiveExpId = randomUUID();

    await adminPool.query(
      `INSERT INTO ludy_hr.business_trip_request
         (org_id, id, legal_entity_id, employee_id, destination, purpose, start_on, end_on, estimated_allowance, status, created_by)
       VALUES
         ($1, $2, $4, $6, 'Secret Trip Dest Erased 14421', 'Secret Trip Purpose Erased 14421', '2026-10-12'::date, '2026-10-12'::date, 500000, 'approved', $8),
         ($1, $3, $5, $7, 'Secret Trip Dest XLE 14421', 'Secret Trip Purpose XLE 14421', '2026-10-13'::date, '2026-10-13'::date, 600000, 'approved', $8)`,
      [orgId, tripErasedReqId, tripOtherLeReqId, entity1, entity2, eTripErased, eTripOtherLe, caseOwner],
    );

    await adminPool.query(
      `INSERT INTO ludy_hr.business_trip_expense
         (org_id, id, legal_entity_id, trip_request_id, employee_id, category, expense_on, amount,
          vendor_name, invoice_number, receipt_filename, receipt_mime_type, receipt_size_bytes, receipt_sha256,
          status, settlement_mode, settlement_month, created_by)
       VALUES
         ($1, $2, $4, $6, $8, 'transport', '2026-10-12'::date, 450000, $10, $11, $12, 'application/pdf', 2048, $13, 'submitted', NULL, NULL, $18),
         ($1, $3, $5, $7, $9, 'lodging', '2026-10-13'::date, 460000, $14, $15, $16, 'application/pdf', 4096, $17, 'approved', 'payroll', $19, $18)`,
      [
        orgId,
        tripErasedExpId,
        tripOtherLeExpId,
        entity1,
        entity2,
        tripErasedReqId,
        tripOtherLeReqId,
        eTripErased,
        eTripOtherLe,
        tripErasedVendor,
        tripErasedInvoice,
        tripErasedFile,
        tripErasedSha,
        tripOtherLeVendor,
        tripOtherLeInvoice,
        tripOtherLeFile,
        tripOtherLeSha,
        caseOwner,
        MONTH,
      ],
    );

    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET erased_at = pg_catalog.now() WHERE org_id = $1 AND id = $2`,
      [orgId, eTripErased],
    );

    // Two distinct live staff_expense_claim rows in entity1:
    // - claim 1 matches eTripErased's trip expense (must be excluded by tripErasedJoin)
    // - claim 2 matches eTripOtherLe's trip expense (must be excluded by tripLeFilter)
    await adminPool.query(
      `INSERT INTO ludy_hr.staff_expense_claim
         (org_id, id, legal_entity_id, employee_id, category, expense_on, amount, vendor_name, invoice_number, has_vat_invoice,
          receipt_filename, receipt_mime_type, receipt_size_bytes, receipt_sha256, status, created_by)
       VALUES
         ($1, $2, $4, $5, 'transport_grab', '2026-10-12'::date, 450000, $6, $7, true, $8, 'application/pdf', 1024, $9, 'submitted', $14),
         ($1, $3, $4, $5, 'stationery_supplies', '2026-10-13'::date, 460000, $10, $11, true, $12, 'application/pdf', 1024, $13, 'submitted', $14)`,
      [
        orgId,
        randomUUID(),
        randomUUID(),
        entity1,
        eLive,
        tripErasedVendor,
        tripErasedInvoice,
        claimErasedFile,
        tripErasedSha,
        tripOtherLeVendor,
        tripOtherLeInvoice,
        claimOtherLeFile,
        tripOtherLeSha,
        caseOwner,
      ],
    );

    const tripForbiddenValues = [
      'Trip Pool Claimer 14421',
      'Trip Pool Live Peer 14421',
      'Trip Pool Erased Peer 14421',
      'Trip Pool Other LE Peer 14421',
      'Secret Trip Dest Erased 14421',
      'Secret Trip Purpose Erased 14421',
      'Secret Trip Dest XLE 14421',
      'Secret Trip Purpose XLE 14421',
      'Secret Trip Dest Live 14421',
      'Secret Trip Purpose Live 14421',
      tripErasedVendor,
      tripErasedInvoice,
      tripErasedSha,
      tripErasedFile,
      claimErasedFile,
      tripOtherLeVendor,
      tripOtherLeInvoice,
      tripOtherLeSha,
      tripOtherLeFile,
      claimOtherLeFile,
      '450000',
      '460000',
      '910000',
      eLive,
      eTripLive,
      eTripErased,
      eTripOtherLe,
      tripErasedReqId,
      tripOtherLeReqId,
      tripLiveReqId,
      tripErasedExpId,
      tripOtherLeExpId,
      tripLiveExpId,
    ];

    // 7a: Neither erased same-LE trip expense nor live cross-LE trip expense may trigger duplicates.
    const resTripIsolated = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'offboarding_expenses_and_commission_pack', month: MONTH, legalEntityId: entity1 },
      {
        actor: asUser(caseOwner),
        orgId,
        idempotencyKey: `inv-p11-c7a-${randomUUID().slice(0, 8)}`,
      },
    );
    const packTripIsolated = expectPack11(resTripIsolated);
    expect(packTripIsolated.staffExpenses.erasedExcludedCount).toBe(0);
    expect(packTripIsolated.staffExpenses.duplicateFlaggedCount).toBe(0);
    expect(packTripIsolated.staffExpenses.invoiceTupleDuplicateCount).toBe(0);
    expect(packTripIsolated.staffExpenses.receiptShaDuplicateCount).toBe(0);
    expect(packTripIsolated.staffExpenses.vendorTupleDuplicateCount).toBe(0);
    expect(packTripIsolated.staffExpenses.buckets.submitted).toEqual({
      claimCount: 2,
      employeeCount: 1,
      suppressed: true,
      amount: null,
    });
    expect(packTripIsolated.staffExpenses.buckets.totalActive).toEqual({
      claimCount: 2,
      employeeCount: 1,
      suppressed: true,
      amount: null,
    });
    assertNoSecrets(resTripIsolated, tripForbiddenValues, 'Case 7a tripLeFilter + tripErasedJoin');

    // 7b: Positive control - a live same-LE business_trip_expense matching claim 1 MUST flag all 3 reasons,
    // proving non-vacuously that loadCrossTableDuplicateInfos queries business_trip_expense.
    await adminPool.query(
      `INSERT INTO ludy_hr.business_trip_request
         (org_id, id, legal_entity_id, employee_id, destination, purpose, start_on, end_on, estimated_allowance, status, created_by)
       VALUES
         ($1, $2, $3, $4, 'Secret Trip Dest Live 14421', 'Secret Trip Purpose Live 14421', '2026-10-12'::date, '2026-10-12'::date, 500000, 'approved', $5)`,
      [orgId, tripLiveReqId, entity1, eTripLive, caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.business_trip_expense
         (org_id, id, legal_entity_id, trip_request_id, employee_id, category, expense_on, amount,
          vendor_name, invoice_number, receipt_filename, receipt_mime_type, receipt_size_bytes, receipt_sha256,
          status, created_by)
       VALUES
         ($1, $2, $3, $4, $5, 'transport', '2026-10-12'::date, 450000, $6, $7, 'trip-live-14421.pdf', 'application/pdf', 2048, $8, 'submitted', $9)`,
      [
        orgId,
        tripLiveExpId,
        entity1,
        tripLiveReqId,
        eTripLive,
        tripErasedVendor,
        tripErasedInvoice,
        tripErasedSha,
        caseOwner,
      ],
    );

    const resTripPositive = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'offboarding_expenses_and_commission_pack', month: MONTH, legalEntityId: entity1 },
      {
        actor: asUser(caseOwner),
        orgId,
        idempotencyKey: `inv-p11-c7b-${randomUUID().slice(0, 8)}`,
      },
    );
    const packTripPositive = expectPack11(resTripPositive);
    expect(packTripPositive.staffExpenses.erasedExcludedCount).toBe(0);
    expect(packTripPositive.staffExpenses.duplicateFlaggedCount).toBe(1);
    expect(packTripPositive.staffExpenses.invoiceTupleDuplicateCount).toBe(1);
    expect(packTripPositive.staffExpenses.receiptShaDuplicateCount).toBe(1);
    expect(packTripPositive.staffExpenses.vendorTupleDuplicateCount).toBe(1);
    assertNoSecrets(
      resTripPositive,
      [...tripForbiddenValues, 'trip-live-14421.pdf'],
      'Case 7b live same-LE business_trip_expense duplicate positive control',
    );
  }, 60_000);
});
