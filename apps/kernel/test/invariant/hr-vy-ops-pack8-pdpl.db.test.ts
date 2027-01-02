// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL 17 security, RBAC, and PDPL invariant suite for Vy-to-HR Pack #8
// (`pit_annual_reconcile_pack`, #14190 / #14220 / #14484):
// - Single-taxpayer and complementary k-anonymity (k >= 2) suppression across months and annual
//   totals, including employee and contractor union guards when two solo months exist alongside
//   a multi-contributor month.
// - GL 3335 reconciliation leakage guards: next-month remittance, prior-year Q4 solo cohort,
//   late-posted prior-year accrual, partial ledger failure, solo December (unpaid & unposted),
//   READ COMMITTED snapshot consistency, partial posting subset, stale GL races, stale annual GL,
//   partial debit, unposted debit, split remittance, all-prior-year opening balance (year - 2,
//   unproven opening, safe year - 2, partial arrears, partial opening), and routine full-year
//   December carryover.
// - `erased_at IS NULL` exclusion from `checklist.missing03Tncn` plus `checklist.erasedCount`,
//   and zero PII / tax ID / sealed value / note / cert ref / UUID / org-name leakage.
// - Exact decimal-string money representation (never JS numbers) on all non-null PIT/GL fields.
// - AI-off determinism, zero DB side effects, generic zero-count admin-only task staging (VI/EN),
//   and zero tasks created when `stageTasks` is false.
// - RBAC and tenancy denials matching `hr_operations_pulse` semantics: member, viewer, cross-admin
//   `expectedOwnerUserId`, NULL `expectedOwnerUserId`, real company/member MCP grants, real
//   `member_vy` agent context, cross-org `legalEntityId`, and same-org multi-entity isolation.
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under
// test and ./fixtures/.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import {
  buildKernelCommands,
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import {
  HR_VY_OPS_DISPATCH_COMMAND,
  HR_VY_OPS_READINESS_QUERY,
  zHouseholdS1aGet,
  type HrVyOpsDispatchResult,
  type HrVyOpsReadinessResult,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  DomainError,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  defineQuery,
  memberVyRuntime,
  parseVaultKey,
  type UserActor,
} from '@ludy/kernel-runtime';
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

type Pack8 = Extract<HrVyOpsDispatchResult['pack'], { kind: 'pit_annual_reconcile_pack' }>;

type LedgerPeriodValues = {
  openingCredit: string;
  debit: string;
  credit: string;
  closingCredit: string;
};

const TAX_YEAR = 2026;
const MONTH = `${TAX_YEAR}-12`;

const DECIMAL_STRING_RE = /^-?\d+(\.\d+)?$/;

const NULL_TOTALS = {
  employeePitTotal: null,
  contractorPitTotal: null,
  expectedTotalPit: null,
  gl3335OpeningCredit: null,
  gl3335OpeningDebit: null,
  gl3335AnnualCredit: null,
  gl3335AnnualDebit: null,
  gl3335ClosingCredit: null,
  gl3335ClosingDebit: null,
  annualDelta: null,
  unpaidRemaining: null,
} as const;

suite('invariant: Vy-to-HR Pack #8 PIT annual reconcile PDPL suppression and RBAC (#14484)', () => {
  const dbName = `ludy_inv_hr_vy_p8_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  let adminUrl = '';
  let ids: DbIdentifiers | undefined;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;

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

  function expectPack8(res: HrVyOpsDispatchResult): Pack8 {
    expect(res.kind).toBe('pit_annual_reconcile_pack');
    expect(res.pack.kind).toBe('pit_annual_reconcile_pack');
    if (res.pack.kind !== 'pit_annual_reconcile_pack') {
      throw new Error(`Expected pit_annual_reconcile_pack, got ${res.pack.kind}`);
    }
    return res.pack;
  }

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const NUMERIC_SECRET_RE = /^\d+(\.\d+)?$/;

  function assertNoSecrets(payload: unknown, secrets: readonly string[], label: string): void {
    const serializedFull = JSON.stringify(payload);
    // Strip confirmed random UUID output fields only for pure-numeric substring checks so a
    // random legalEntityId or stagedTaskId cannot flake when it happens to contain digits like
    // '500000' or '777777'. Non-numeric secrets (including forbidden UUIDs) still scan full JSON.
    let serializedForNumeric = serializedFull;
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      const clone: Record<string, unknown> = { ...(payload as Record<string, unknown>) };
      if (typeof clone.legalEntityId === 'string' && UUID_RE.test(clone.legalEntityId)) {
        clone.legalEntityId = '<uuid>';
      }
      if (Array.isArray(clone.stagedTaskIds)) {
        clone.stagedTaskIds = clone.stagedTaskIds.map((id) =>
          typeof id === 'string' && UUID_RE.test(id) ? '<uuid>' : id,
        );
      }
      serializedForNumeric = JSON.stringify(clone);
    }
    for (const secret of secrets) {
      const haystack = NUMERIC_SECRET_RE.test(secret) ? serializedForNumeric : serializedFull;
      expect(haystack, `${label} leaked forbidden value: ${secret}`).not.toContain(secret);
    }
  }

  function assertMonthSuppressedNull(pack: Pack8, month: string, label: string): void {
    const row = pack.months.find((m) => m.month === month);
    expect(row, `${label}: missing month row ${month}`).toBeDefined();
    expect(row, `${label}: month ${month} must be suppressed with all money fields null`).toMatchObject({
      suppressed: true,
      employeePit: null,
      contractorPit: null,
      expectedPit: null,
      gl3335Credit: null,
      gl3335Debit: null,
      delta: null,
    });
  }

  function assertMoneyStringOrNull(value: unknown, label: string): void {
    if (value === null) return;
    expect(typeof value, `${label} must be a decimal string or null`).toBe('string');
    expect(value as string, `${label} must match decimal string format`).toMatch(
      DECIMAL_STRING_RE,
    );
  }

  function assertPack8MoneyStrings(pack: Pack8, label: string): void {
    for (const [k, v] of Object.entries(pack.totals)) {
      assertMoneyStringOrNull(v, `${label}.totals.${k}`);
    }
    for (const m of pack.months) {
      assertMoneyStringOrNull(m.employeePit, `${label}.months[${m.month}].employeePit`);
      assertMoneyStringOrNull(m.contractorPit, `${label}.months[${m.month}].contractorPit`);
      assertMoneyStringOrNull(m.expectedPit, `${label}.months[${m.month}].expectedPit`);
      assertMoneyStringOrNull(m.gl3335Credit, `${label}.months[${m.month}].gl3335Credit`);
      assertMoneyStringOrNull(m.gl3335Debit, `${label}.months[${m.month}].gl3335Debit`);
      assertMoneyStringOrNull(m.delta, `${label}.months[${m.month}].delta`);
    }
  }

  async function assertGenericZeroCountTask(
    orgId: string,
    taskId: string,
    secrets: readonly string[],
    label: string,
  ): Promise<void> {
    const taskRow = (
      await adminPool.query<{
        title: string;
        description: string;
        assignee_position_id: string | null;
      }>(
        `SELECT title, description, assignee_position_id
         FROM ludy_kernel.task
         WHERE org_id = $1 AND id = $2`,
        [orgId, taskId],
      )
    ).rows[0]!;
    expect(taskRow.assignee_position_id, `${label} must be unassigned admin-only`).toBeNull();
    expect(taskRow.title, `${label} title must contain zero digits`).not.toMatch(/\d/);
    expect(taskRow.description, `${label} description must contain zero digits`).not.toMatch(/\d/);
    assertNoSecrets(taskRow, secrets, label);
  }

  async function mkUser(tag: string): Promise<string> {
    const db = createDb(appPool);
    return upsertIdentity(db, {
      issuer: 'inv-hr-vy-pack8-14484',
      subject: `${tag}-${randomUUID()}`,
      email: `${tag}-${randomUUID().slice(0, 8)}@inv-pack8.test`,
      name: null,
    });
  }

  // Fresh owner per org avoids hitting the org_create_per_day = 5 limit.
  async function createCaseOrg(
    name: string,
  ): Promise<{ orgId: string; entityId: string; caseOwner: string }> {
    const caseOwner = await mkUser('case-owner');
    const { orgId } = await createOrg(rt, asUser(caseOwner), name);
    const entityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;
    return { orgId, entityId, caseOwner };
  }

  async function seedFrozenRun(
    targetOrg: string,
    targetEntity: string,
    runMonth: string,
    lines: Array<{ employeeId: string; pit: string }>,
    createdBy: string,
  ): Promise<string> {
    const runId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_run (org_id, id, legal_entity_id, month, status, working_days, created_by)
       VALUES ($1, $2, $3, $4, 'draft', 22, $5)`,
      [targetOrg, runId, targetEntity, runMonth, createdBy],
    );
    for (const line of lines) {
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_line
           (org_id, id, legal_entity_id, run_id, employee_id, kind, status,
            gross, employee_insurance, employer_insurance, union_fee,
            taxable_income, pit, net, employer_cost, created_by)
         VALUES
           ($1, $2, $3, $4, $5, 'pay', 'calculated',
            25000000.00, 0.00, 0.00, 0.00,
            10000000.00, $6::numeric(20,2), 20000000.00, 25000000.00, $7)`,
        [targetOrg, randomUUID(), targetEntity, runId, line.employeeId, line.pit, createdBy],
      );
    }
    await adminPool.query(
      `UPDATE ludy_hr.payroll_run
       SET status = 'approved', approved_by = $3, approved_at = pg_catalog.now(), approval = '{}'::jsonb
       WHERE org_id = $1 AND id = $2`,
      [targetOrg, runId, createdBy],
    );
    return runId;
  }

  function makeGlRuntime(
    ledgerHandler: (period: string) => LedgerPeriodValues | Promise<LedgerPeriodValues>,
  ): Runtime {
    const shippedWithFinance = ['kernel', 'hr', 'finance'] as const;
    const ledgerStub = defineQuery({
      name: 'finance.ledger.period',
      input: zHouseholdS1aGet,
      access: ['owner', 'admin'],
      handler: async (_ctx, inp) => {
        const row = await ledgerHandler(inp.period);
        return {
          trialBalance: {
            rows: [
              {
                accountCode: '3335',
                accountName: 'PIT payable',
                parentCode: '333',
                level: 2,
                openingDebit: '0',
                openingCredit: row.openingCredit,
                debit: row.debit,
                credit: row.credit,
                closingDebit: '0',
                closingCredit: row.closingCredit,
              },
            ],
          },
        };
      },
    });
    return new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      subjectVault: new SubjectVault(
        new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]).deriveKeys(
          SUBJECT_WRAP_INFO,
        ),
      ),
      readAuditKey: randomBytes(32),
    }).register({
      commands: [...buildKernelCommands({ shippedModules: shippedWithFinance }), ...hrCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: 'in.test',
          apps: {
            shipped: shippedWithFinance,
            deployment: shippedWithFinance,
            entitlements: async () => ['full'],
          },
        }),
        ...hrQueries,
        ledgerStub,
      ],
    });
  }

  function makeStaticGlRuntime(ledgerByPeriod: Record<string, LedgerPeriodValues>): Runtime {
    return makeGlRuntime(
      (period) =>
        ledgerByPeriod[period] ?? {
          openingCredit: '0',
          debit: '0',
          credit: '0',
          closingCredit: '0',
        },
    );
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
  }, 120_000);

  afterAll(async () => {
    await Promise.all([workerPool?.end(), appPool?.end(), adminPool?.end()]);
    if (!ADMIN) return;
    await dropTestDatabase(ADMIN, dbName);
  }, 60_000);

  it('Case 1: enforces single-taxpayer suppression, erased_at IS NULL on missing03Tncn, AI-off determinism, zero PII, zero DB side effects, and generic zero-count VI task staging', async () => {
    const { orgId, entityId, caseOwner } = await createCaseOrg('Inv Pack8 Solo Taxpayer Org');
    const admin = await mkUser('c1-admin');
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin')`,
      [orgId, admin],
    );

    const readiness = await rt.query<HrVyOpsReadinessResult>(
      HR_VY_OPS_READINESS_QUERY,
      {},
      { actor: asUser(admin), orgId },
    );
    expect(readiness.appEnabled).toBe(true);
    expect(readiness.supportedPacks).toContain('pit_annual_reconcile_pack');

    const soloEmp = randomUUID();
    const zeroEmp = randomUUID();
    const erasedEmp = randomUUID();
    const soloName = 'PIT Solo Taxpayer Synthetic 14484';
    const zeroName = 'PIT Zero Taxpayer Synthetic 14484';
    const erasedName = 'PIT Erased Taxpayer Synthetic 14484';
    const empNote = 'Private emp note 14484';
    const hrNote = 'Private HR note 14484';
    const certRef = 'CERT-REF-14484';
    const erasedNote = 'Erased pit note 14484';
    const erasedHrNote = 'Erased HR note 14484';
    const erasedCertRef = 'ERASED-CERT-REF-14484';
    const secretSealedId = 'ludy:s1:00000000-0000-4000-8000-000000000008:id1';
    const secretEmpTaxCode = 'ludy:s1:00000000-0000-4000-8000-000000000008:tax1';
    const secretErasedTaxCode = 'ludy:s1:00000000-0000-4000-8000-000000000008:taxe';

    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee
         (org_id, id, legal_entity_id, display_name, status, ended_on, erased_at,
          national_id_sealed, tax_code_sealed, created_by)
       VALUES
         ($1, $2, $5, $6, 'active', NULL, NULL, $9, $10, $12),
         ($1, $3, $5, $7, 'active', NULL, NULL, NULL, NULL, $12),
         ($1, $4, $5, $8, 'ended', '2010-01-01'::date, pg_catalog.now(), $9, $11, $12)`,
      [
        orgId,
        soloEmp,
        zeroEmp,
        erasedEmp,
        entityId,
        soloName,
        zeroName,
        erasedName,
        secretSealedId,
        secretEmpTaxCode,
        secretErasedTaxCode,
        caseOwner,
      ],
    );

    const runId = await seedFrozenRun(
      orgId,
      entityId,
      '2026-03',
      [
        { employeeId: soloEmp, pit: '1234567.00' },
        { employeeId: zeroEmp, pit: '0.00' },
      ],
      caseOwner,
    );

    const itemSoloId = randomUUID();
    const itemZeroId = randomUUID();
    const itemErasedId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.pit_finalization_item
         (org_id, id, legal_entity_id, tax_year, employee_id, eligibility_status,
          authorization_status, certificate_03_issued, certificate_03_ref, employee_note, hr_note, erased_at)
       VALUES
         ($1, $2, $5, $6, $7, 'eligible', 'pending_employee', false, NULL, $10, $11, NULL),
         ($1, $3, $5, $6, $8, 'ineligible_mid_year', 'declined', false, $12, NULL, NULL, NULL),
         ($1, $4, $5, $6, $9, 'ineligible_ended', 'declined', false, $15, $13, $14, pg_catalog.now())`,
      [
        orgId,
        itemSoloId,
        itemZeroId,
        itemErasedId,
        entityId,
        TAX_YEAR,
        soloEmp,
        zeroEmp,
        erasedEmp,
        empNote,
        hrNote,
        certRef,
        erasedNote,
        erasedHrNote,
        erasedCertRef,
      ],
    );

    const itemsBefore = (
      await adminPool.query(
        `SELECT id, employee_id, eligibility_status, authorization_status,
                certificate_03_issued, certificate_03_ref, employee_note, hr_note,
                erased_at, updated_at
         FROM ludy_hr.pit_finalization_item
         WHERE org_id = $1
         ORDER BY id`,
        [orgId],
      )
    ).rows;
    const runStatusBefore = (
      await adminPool.query<{ status: string }>(
        `SELECT status FROM ludy_hr.payroll_run WHERE org_id = $1 AND id = $2`,
        [orgId, runId],
      )
    ).rows[0]!.status;

    const soloRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month: MONTH, stageTasks: true, language: 'vi' },
      {
        actor: asUser(admin),
        orgId,
        idempotencyKey: `inv-p8-c1-${randomUUID().slice(0, 8)}`,
      },
    );

    expect(soloRes.ai).toBe('off');
    expect(soloRes.fallback).toBe(false);
    expect(soloRes.autoApproved).toBe(0);
    expect(soloRes.autoTerminated).toBe(0);
    expect(soloRes.outboundSendsCreated).toBe(0);
    expect(soloRes.requiresHumanApproval).toBe(true);
    expect(soloRes.stagedTaskIds).toHaveLength(1);

    const pack = expectPack8(soloRes);
    assertPack8MoneyStrings(pack, 'Case 1');
    expect(pack.taxYear).toBe(TAX_YEAR);
    expect(pack.glAvailable).toBe(false);
    expect(pack.status).toBe('unposted');
    expect(pack.employeePitSuppressed).toBe(true);
    expect(pack.contractorPitSuppressed).toBe(false);
    expect(pack.totalsSuppressed).toBe(true);
    expect(pack.totals).toEqual(NULL_TOTALS);
    expect(pack.discrepancies).toMatchObject({
      unpostedMonths: 1,
      notDueMonths: 11,
      frozenRunCount: 1,
    });
    expect(pack.suppressedMonthCount).toBe(1);
    assertMonthSuppressedNull(pack, '2026-03', 'Case 1');
    expect(pack.months.find((m) => m.month === '2026-03')!.status).toBe('unposted');
    // Erased row is tracked in erasedCount and excluded from missing03Tncn.
    expect(pack.checklist).toMatchObject({
      total: 3,
      eligible: 1,
      pendingAuth: 1,
      declined: 2,
      missing03Tncn: 1,
      erasedCount: 1,
    });
    expect(soloRes.draftTasks).toEqual([
      expect.objectContaining({ key: 'pit_annual.gl_unavailable', priority: 'medium', count: 1 }),
      expect.objectContaining({ key: 'pit_annual.checklist_review', priority: 'medium', count: 2 }),
    ]);
    expect(soloRes.summaryVi).toContain('ẩn tổng năm');

    const secrets = [
      soloEmp,
      zeroEmp,
      erasedEmp,
      itemSoloId,
      itemZeroId,
      itemErasedId,
      runId,
      soloName,
      zeroName,
      erasedName,
      empNote,
      hrNote,
      certRef,
      erasedNote,
      erasedHrNote,
      erasedCertRef,
      'ludy:s1:',
      secretSealedId,
      secretEmpTaxCode,
      secretErasedTaxCode,
      '1234567',
      'Inv Pack8 Solo Taxpayer Org',
    ];
    assertNoSecrets(soloRes, secrets, 'Case 1 Pack #8 result');
    await assertGenericZeroCountTask(
      orgId,
      soloRes.stagedTaskIds[0]!,
      secrets,
      'Case 1 staged VI task',
    );

    // Zero DB side effects on payroll_run status or pit_finalization_item rows.
    const runStatusAfter = (
      await adminPool.query<{ status: string }>(
        `SELECT status FROM ludy_hr.payroll_run WHERE org_id = $1 AND id = $2`,
        [orgId, runId],
      )
    ).rows[0]!.status;
    expect(runStatusAfter).toBe(runStatusBefore);
    const itemsAfter = (
      await adminPool.query(
        `SELECT id, employee_id, eligibility_status, authorization_status,
                certificate_03_issued, certificate_03_ref, employee_note, hr_note,
                erased_at, updated_at
         FROM ludy_hr.pit_finalization_item
         WHERE org_id = $1
         ORDER BY id`,
        [orgId],
      )
    ).rows;
    expect(itemsAfter).toEqual(itemsBefore);
  }, 60_000);

  it('Case 2: enforces complementary suppression across months including solo contractor, solo employee, and both union guards', async () => {
    // 2a: 2 employees in M02 & M03 + 1 solo contractor in M02.
    const orgCon = await createCaseOrg('Inv Pack8 Comp Solo Contractor Org');
    const ce1 = randomUUID();
    const ce2 = randomUUID();
    const cSolo = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $3, 'PIT Comp Emp A', 'active', $4),
         ($1, $5, $3, 'PIT Comp Emp B', 'active', $4)`,
      [orgCon.orgId, ce1, orgCon.entityId, orgCon.caseOwner, ce2],
    );
    await seedFrozenRun(
      orgCon.orgId,
      orgCon.entityId,
      '2026-02',
      [
        { employeeId: ce1, pit: '1000000.00' },
        { employeeId: ce2, pit: '2000000.00' },
      ],
      orgCon.caseOwner,
    );
    await seedFrozenRun(
      orgCon.orgId,
      orgCon.entityId,
      '2026-03',
      [
        { employeeId: ce1, pit: '1500000.00' },
        { employeeId: ce2, pit: '2500000.00' },
      ],
      orgCon.caseOwner,
    );
    const conTaxCode2a = 'ludy:s1:00000000-0000-4000-8000-000000000008:ctax1';
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor
         (org_id, id, legal_entity_id, display_name, residency_status, tax_code_sealed, has_tax_code, status, created_by)
       VALUES ($1, $2, $3, 'PIT Comp Contractor Solo', 'resident', $5, true, 'active', $4)`,
      [orgCon.orgId, cSolo, orgCon.entityId, orgCon.caseOwner, conTaxCode2a],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor_payout
         (org_id, id, legal_entity_id, contractor_id, payout_month, payout_date, description,
          cost_function, gross_amount, pit_rate, pit_amount, net_amount, status, approved_by, approved_at, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-02', '2026-02-15'::date, 'Design work',
          'admin', 5000000, 0.1, 500000, 4500000, 'approved', $5, pg_catalog.now(), $5)`,
      [orgCon.orgId, randomUUID(), orgCon.entityId, cSolo, orgCon.caseOwner],
    );
    const resCon = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month: MONTH },
      {
        actor: asUser(orgCon.caseOwner),
        orgId: orgCon.orgId,
        idempotencyKey: `inv-p8-c2a-${randomUUID().slice(0, 8)}`,
      },
    );
    const packCon = expectPack8(resCon);
    assertPack8MoneyStrings(packCon, 'Case 2a');
    expect(packCon.contractorPitSuppressed).toBe(true);
    expect(packCon.employeePitSuppressed).toBe(false);
    expect(packCon.totalsSuppressed).toBe(true);
    expect(packCon.totals.contractorPitTotal).toBeNull();
    expect(packCon.totals.employeePitTotal).toBeNull();
    expect(packCon.totals.expectedTotalPit).toBeNull();
    expect(packCon.suppressedMonthCount).toBe(2);
    assertMonthSuppressedNull(packCon, '2026-02', 'Case 2a');
    assertMonthSuppressedNull(packCon, '2026-03', 'Case 2a');
    assertNoSecrets(
      resCon,
      ['500000', 'PIT Comp Contractor Solo', cSolo, 'ludy:s1:', conTaxCode2a],
      'Case 2a',
    );

    // 2b: Single solo employee in M02 + multi-employee M03 suppresses both months.
    const orgEmp = await createCaseOrg('Inv Pack8 Comp Solo Emp Org');
    const es1 = randomUUID();
    const es2 = randomUUID();
    const es3 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $5, 'Comp Emp Solo', 'active', $6),
         ($1, $3, $5, 'Comp Emp Multi A', 'active', $6),
         ($1, $4, $5, 'Comp Emp Multi B', 'active', $6)`,
      [orgEmp.orgId, es1, es2, es3, orgEmp.entityId, orgEmp.caseOwner],
    );
    await seedFrozenRun(
      orgEmp.orgId,
      orgEmp.entityId,
      '2026-02',
      [{ employeeId: es1, pit: '314159.00' }],
      orgEmp.caseOwner,
    );
    await seedFrozenRun(
      orgEmp.orgId,
      orgEmp.entityId,
      '2026-03',
      [
        { employeeId: es2, pit: '1100000.00' },
        { employeeId: es3, pit: '2100000.00' },
      ],
      orgEmp.caseOwner,
    );
    const resEmp = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month: MONTH },
      {
        actor: asUser(orgEmp.caseOwner),
        orgId: orgEmp.orgId,
        idempotencyKey: `inv-p8-c2b-${randomUUID().slice(0, 8)}`,
      },
    );
    const packEmp = expectPack8(resEmp);
    assertPack8MoneyStrings(packEmp, 'Case 2b');
    expect(packEmp.employeePitSuppressed).toBe(false);
    expect(packEmp.totalsSuppressed).toBe(false);
    expect(packEmp.suppressedMonthCount).toBe(2);
    assertMonthSuppressedNull(packEmp, '2026-02', 'Case 2b');
    assertMonthSuppressedNull(packEmp, '2026-03', 'Case 2b');
    assertNoSecrets(resEmp, ['314159', 'Comp Emp Solo', es1], 'Case 2b');

    // 2c: Employee union guard with 2 solo months (M02, M03) + 1 multi-employee month (M04).
    const orgEmpUnion = await createCaseOrg('Inv Pack8 Emp Union Guard Org');
    const ue1 = randomUUID();
    const ue2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $4, 'Union Emp A', 'active', $5),
         ($1, $3, $4, 'Union Emp B', 'active', $5)`,
      [orgEmpUnion.orgId, ue1, ue2, orgEmpUnion.entityId, orgEmpUnion.caseOwner],
    );
    await seedFrozenRun(
      orgEmpUnion.orgId,
      orgEmpUnion.entityId,
      '2026-02',
      [{ employeeId: ue1, pit: '414141.00' }],
      orgEmpUnion.caseOwner,
    );
    await seedFrozenRun(
      orgEmpUnion.orgId,
      orgEmpUnion.entityId,
      '2026-03',
      [{ employeeId: ue2, pit: '525252.00' }],
      orgEmpUnion.caseOwner,
    );
    await seedFrozenRun(
      orgEmpUnion.orgId,
      orgEmpUnion.entityId,
      '2026-04',
      [
        { employeeId: ue1, pit: '1000000.00' },
        { employeeId: ue2, pit: '2000000.00' },
      ],
      orgEmpUnion.caseOwner,
    );
    const resEmpUnion = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month: MONTH },
      {
        actor: asUser(orgEmpUnion.caseOwner),
        orgId: orgEmpUnion.orgId,
        idempotencyKey: `inv-p8-c2c-${randomUUID().slice(0, 8)}`,
      },
    );
    const packEmpUnion = expectPack8(resEmpUnion);
    assertPack8MoneyStrings(packEmpUnion, 'Case 2c');
    expect(packEmpUnion.suppressedMonthCount).toBe(3);
    assertMonthSuppressedNull(packEmpUnion, '2026-02', 'Case 2c');
    assertMonthSuppressedNull(packEmpUnion, '2026-03', 'Case 2c');
    assertMonthSuppressedNull(packEmpUnion, '2026-04', 'Case 2c');
    assertNoSecrets(resEmpUnion, ['414141', '525252', ue1, ue2], 'Case 2c');

    // 2d: Contractor union guard with 2 solo months (M02, M03) + 1 multi-contractor month (M04).
    const orgConUnion = await createCaseOrg('Inv Pack8 Con Union Guard Org');
    const uc1 = randomUUID();
    const uc2 = randomUUID();
    const conTaxCode2d1 = 'ludy:s1:00000000-0000-4000-8000-000000000008:ctax2';
    const conTaxCode2d2 = 'ludy:s1:00000000-0000-4000-8000-000000000008:ctax3';
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor
         (org_id, id, legal_entity_id, display_name, residency_status, tax_code_sealed, has_tax_code, status, created_by)
       VALUES
         ($1, $2, $4, 'Union Con A', 'resident', $6, true, 'active', $5),
         ($1, $3, $4, 'Union Con B', 'resident', $7, true, 'active', $5)`,
      [orgConUnion.orgId, uc1, uc2, orgConUnion.entityId, orgConUnion.caseOwner, conTaxCode2d1, conTaxCode2d2],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor_payout
         (org_id, id, legal_entity_id, contractor_id, payout_month, payout_date, description,
          cost_function, gross_amount, pit_rate, pit_amount, net_amount, status, approved_by, approved_at, created_by)
       VALUES
         ($1, $2, $6, $7, '2026-02', '2026-02-10'::date, 'C1 Feb', 'admin', 6161610, 0.1, 616161, 5545449, 'approved', $9, pg_catalog.now(), $9),
         ($1, $3, $6, $8, '2026-03', '2026-03-10'::date, 'C2 Mar', 'admin', 7272720, 0.1, 727272, 6545448, 'approved', $9, pg_catalog.now(), $9),
         ($1, $4, $6, $7, '2026-04', '2026-04-10'::date, 'C1 Apr', 'admin', 10000000, 0.1, 1000000, 9000000, 'approved', $9, pg_catalog.now(), $9),
         ($1, $5, $6, $8, '2026-04', '2026-04-15'::date, 'C2 Apr', 'admin', 20000000, 0.1, 2000000, 18000000, 'approved', $9, pg_catalog.now(), $9)`,
      [
        orgConUnion.orgId,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        orgConUnion.entityId,
        uc1,
        uc2,
        orgConUnion.caseOwner,
      ],
    );
    const resConUnion = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month: MONTH },
      {
        actor: asUser(orgConUnion.caseOwner),
        orgId: orgConUnion.orgId,
        idempotencyKey: `inv-p8-c2d-${randomUUID().slice(0, 8)}`,
      },
    );
    const packConUnion = expectPack8(resConUnion);
    assertPack8MoneyStrings(packConUnion, 'Case 2d');
    expect(packConUnion.suppressedMonthCount).toBe(3);
    assertMonthSuppressedNull(packConUnion, '2026-02', 'Case 2d');
    assertMonthSuppressedNull(packConUnion, '2026-03', 'Case 2d');
    assertMonthSuppressedNull(packConUnion, '2026-04', 'Case 2d');
    assertNoSecrets(
      resConUnion,
      ['616161', '727272', uc1, uc2, 'ludy:s1:', conTaxCode2d1, conTaxCode2d2],
      'Case 2d',
    );
  }, 60_000);

  it('Case 3: exposes safe multi-person aggregates as exact decimal strings with zero PII and zero task writes when stageTasks is false', async () => {
    const { orgId, entityId, caseOwner } = await createCaseOrg('Inv Pack8 Safe Org');
    const safeE1 = randomUUID();
    const safeE2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $3, 'PIT Safe Emp A', 'active', $4),
         ($1, $5, $3, 'PIT Safe Emp B', 'active', $4)`,
      [orgId, safeE1, entityId, caseOwner, safeE2],
    );
    await seedFrozenRun(
      orgId,
      entityId,
      '2026-01',
      [
        { employeeId: safeE1, pit: '1000000.25' },
        { employeeId: safeE2, pit: '2000000.50' },
      ],
      caseOwner,
    );
    await seedFrozenRun(
      orgId,
      entityId,
      '2026-02',
      [
        { employeeId: safeE1, pit: '1200000.00' },
        { employeeId: safeE2, pit: '1800000.25' },
      ],
      caseOwner,
    );

    const taskCountBefore = (
      await adminPool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM ludy_kernel.task WHERE org_id = $1`,
        [orgId],
      )
    ).rows[0]!.cnt;

    const safeRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month: MONTH },
      {
        actor: asUser(caseOwner),
        orgId,
        idempotencyKey: `inv-p8-c3-${randomUUID().slice(0, 8)}`,
      },
    );
    const pack = expectPack8(safeRes);
    assertPack8MoneyStrings(pack, 'Case 3');
    expect(safeRes.ai).toBe('off');
    expect(safeRes.stagedTaskIds).toEqual([]);
    expect(pack.totalsSuppressed).toBe(false);
    expect(pack.employeePitSuppressed).toBe(false);
    expect(pack.contractorPitSuppressed).toBe(false);
    expect(pack.suppressedMonthCount).toBe(0);
    expect(pack.totals.employeePitTotal).toBe('6000001');
    expect(pack.totals.contractorPitTotal).toBe('0');
    expect(pack.totals.expectedTotalPit).toBe('6000001');
    expect(pack.months.find((m) => m.month === '2026-01')?.employeePit).toBe('3000000.75');
    expect(pack.months.find((m) => m.month === '2026-02')?.employeePit).toBe('3000000.25');
    expect(pack.discrepancies).toMatchObject({
      unpostedMonths: 2,
      notDueMonths: 10,
      frozenRunCount: 2,
    });
    assertNoSecrets(
      safeRes,
      [
        safeE1,
        safeE2,
        'PIT Safe Emp A',
        'PIT Safe Emp B',
        'Inv Pack8 Safe Org',
        '1000000.25',
        '2000000.5',
        '1200000',
        '1800000.25',
      ],
      'Case 3',
    );

    const taskCountAfter = (
      await adminPool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM ludy_kernel.task WHERE org_id = $1`,
        [orgId],
      )
    ).rows[0]!.cnt;
    expect(taskCountAfter).toBe(taskCountBefore);
  }, 60_000);

  it('Case 4: guards GL 3335 remittance, prior-year Q4/late-posted cohorts, partial ledger failure, and solo December', async () => {
    // 4a: Next-month GL 3335 remittance leak guard on an UNSUPPRESSED month row.
    // Two solo months (M03, M05) trigger the employee union guard against multi-employee M01,
    // leaving remittance-only M04 with suppressed === false so suppressAllMonthGl is tested directly.
    const orgRemit = await createCaseOrg('Inv Pack8 Next-Month Solo Remit Org');
    const rmE1 = randomUUID();
    const rmE2 = randomUUID();
    const rmSolo = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $5, 'Remit Multi Emp A', 'active', $6),
         ($1, $3, $5, 'Remit Multi Emp B', 'active', $6),
         ($1, $4, $5, 'Remit Solo Emp', 'active', $6)`,
      [orgRemit.orgId, rmE1, rmE2, rmSolo, orgRemit.entityId, orgRemit.caseOwner],
    );
    await seedFrozenRun(
      orgRemit.orgId,
      orgRemit.entityId,
      '2026-01',
      [
        { employeeId: rmE1, pit: '1000000.00' },
        { employeeId: rmE2, pit: '2000000.00' },
      ],
      orgRemit.caseOwner,
    );
    await seedFrozenRun(
      orgRemit.orgId,
      orgRemit.entityId,
      '2026-03',
      [{ employeeId: rmSolo, pit: '1234567.00' }],
      orgRemit.caseOwner,
    );
    await seedFrozenRun(
      orgRemit.orgId,
      orgRemit.entityId,
      '2026-05',
      [{ employeeId: rmSolo, pit: '2345678.00' }],
      orgRemit.caseOwner,
    );
    const remitRt = makeStaticGlRuntime({
      '2026': { openingCredit: '0', credit: '6580245', debit: '4234567', closingCredit: '2345678' },
      '2026-01': { openingCredit: '0', credit: '3000000', debit: '3000000', closingCredit: '0' },
      '2026-03': { openingCredit: '0', credit: '1234567', debit: '0', closingCredit: '1234567' },
      '2026-04': { openingCredit: '1234567', credit: '0', debit: '1234567', closingCredit: '0' },
      '2026-05': { openingCredit: '0', credit: '2345678', debit: '0', closingCredit: '2345678' },
    });
    const remitRes = await remitRt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month: MONTH },
      {
        actor: asUser(orgRemit.caseOwner),
        orgId: orgRemit.orgId,
        idempotencyKey: `inv-p8-c4a-${randomUUID().slice(0, 8)}`,
      },
    );
    const remitPack = expectPack8(remitRes);
    assertPack8MoneyStrings(remitPack, 'Case 4a');
    expect(remitPack.glAvailable).toBe(true);
    expect(remitPack.totalsSuppressed).toBe(false);
    expect(remitPack.totals.gl3335AnnualCredit).toBeNull();
    expect(remitPack.totals.gl3335AnnualDebit).toBeNull();
    expect(remitPack.totals.gl3335ClosingCredit).toBeNull();
    assertMonthSuppressedNull(remitPack, '2026-01', 'Case 4a');
    assertMonthSuppressedNull(remitPack, '2026-03', 'Case 4a');
    assertMonthSuppressedNull(remitPack, '2026-05', 'Case 4a');
    const apr = remitPack.months.find((m) => m.month === '2026-04')!;
    expect(apr.suppressed).toBe(false);
    expect(apr.gl3335Credit).toBeNull();
    expect(apr.gl3335Debit).toBeNull();
    expect(apr.delta).toBeNull();
    assertNoSecrets(remitRes, ['1234567', '2345678', rmSolo, 'Remit Solo Emp'], 'Case 4a');

    // 4b: Prior-year Q4 solo taxpayer (2025-11), late-posted prior-year accrual, and partial ledger failure.
    const orgPrev = await createCaseOrg('Inv Pack8 Prior Year Q4 Solo Org');
    const pe1 = randomUUID();
    const pe2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $4, 'Prev Emp A', 'active', $5),
         ($1, $3, $4, 'Prev Emp B', 'active', $5)`,
      [orgPrev.orgId, pe1, pe2, orgPrev.entityId, orgPrev.caseOwner],
    );
    await seedFrozenRun(
      orgPrev.orgId,
      orgPrev.entityId,
      '2025-11',
      [{ employeeId: pe1, pit: '777777.00' }],
      orgPrev.caseOwner,
    );
    await seedFrozenRun(
      orgPrev.orgId,
      orgPrev.entityId,
      '2026-01',
      [
        { employeeId: pe1, pit: '1000000.00' },
        { employeeId: pe2, pit: '2000000.00' },
      ],
      orgPrev.caseOwner,
    );
    await seedFrozenRun(
      orgPrev.orgId,
      orgPrev.entityId,
      '2026-02',
      [
        { employeeId: pe1, pit: '1200000.00' },
        { employeeId: pe2, pit: '1800000.00' },
      ],
      orgPrev.caseOwner,
    );

    const prevDecRt = makeStaticGlRuntime({
      '2026': { openingCredit: '777777', credit: '6000000', debit: '6777777', closingCredit: '0' },
      '2026-01': {
        openingCredit: '777777',
        credit: '3000000',
        debit: '3777777',
        closingCredit: '0',
      },
      '2026-02': { openingCredit: '0', credit: '3000000', debit: '3000000', closingCredit: '0' },
    });
    const prevDecRes = await prevDecRt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month: MONTH },
      {
        actor: asUser(orgPrev.caseOwner),
        orgId: orgPrev.orgId,
        idempotencyKey: `inv-p8-c4b1-${randomUUID().slice(0, 8)}`,
      },
    );
    const prevDecPack = expectPack8(prevDecRes);
    assertPack8MoneyStrings(prevDecPack, 'Case 4b prevDec');
    expect(prevDecPack.glAvailable).toBe(true);
    expect(prevDecPack.totalsSuppressed).toBe(false);
    expect(prevDecPack.totals.expectedTotalPit).toBe('6000000');
    expect(prevDecPack.totals.gl3335OpeningCredit).toBeNull();
    expect(prevDecPack.totals.gl3335OpeningDebit).toBeNull();
    expect(prevDecPack.totals.gl3335AnnualCredit).toBeNull();
    expect(prevDecPack.totals.gl3335AnnualDebit).toBeNull();
    expect(prevDecPack.totals.gl3335ClosingCredit).toBeNull();
    expect(prevDecPack.totals.gl3335ClosingDebit).toBeNull();
    expect(prevDecPack.totals.annualDelta).toBeNull();
    expect(prevDecPack.totals.unpaidRemaining).toBeNull();
    const janPrev = prevDecPack.months.find((m) => m.month === '2026-01')!;
    expect(janPrev.gl3335Debit).toBeNull();
    expect(janPrev.gl3335Credit).toBeNull();
    expect(janPrev.delta).toBeNull();
    assertNoSecrets(prevDecRes, ['777777'], 'Case 4b prevDec');

    const latePostRt = makeStaticGlRuntime({
      '2026': { openingCredit: '0', credit: '6777777', debit: '6777777', closingCredit: '0' },
      '2026-01': { openingCredit: '0', credit: '3777777', debit: '3777777', closingCredit: '0' },
      '2026-02': { openingCredit: '0', credit: '3000000', debit: '3000000', closingCredit: '0' },
    });
    const latePostRes = await latePostRt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month: MONTH },
      {
        actor: asUser(orgPrev.caseOwner),
        orgId: orgPrev.orgId,
        idempotencyKey: `inv-p8-c4b2-${randomUUID().slice(0, 8)}`,
      },
    );
    const latePostPack = expectPack8(latePostRes);
    assertPack8MoneyStrings(latePostPack, 'Case 4b latePost');
    expect(latePostPack.totals.annualDelta).toBeNull();
    expect(latePostPack.months.find((m) => m.month === '2026-01')!.delta).toBeNull();
    assertNoSecrets(latePostRes, ['777777'], 'Case 4b latePost');

    const partialLedgerRt = makeGlRuntime((period) => {
      if (period === '2026' || period === '2026-06') {
        throw new DomainError('PERIOD_TOO_LARGE', 400, 'Period too large');
      }
      const isJan = period === '2026-01';
      return {
        openingCredit: isJan ? '777777' : '0',
        debit: isJan ? '3777777' : '0',
        credit: isJan ? '3000000' : '0',
        closingCredit: '0',
      };
    });
    const partialRes = await partialLedgerRt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month: MONTH },
      {
        actor: asUser(orgPrev.caseOwner),
        orgId: orgPrev.orgId,
        idempotencyKey: `inv-p8-c4b3-${randomUUID().slice(0, 8)}`,
      },
    );
    const partialPack = expectPack8(partialRes);
    assertPack8MoneyStrings(partialPack, 'Case 4b partial');
    expect(partialPack.glAvailable).toBe(false);
    expect(partialPack.totals.gl3335OpeningCredit).toBeNull();
    expect(partialPack.totals.gl3335AnnualCredit).toBeNull();
    expect(partialPack.totals.annualDelta).toBeNull();
    expect(partialPack.months.find((m) => m.month === '2026-01')!.gl3335Debit).toBeNull();
    assertNoSecrets(partialRes, ['777777'], 'Case 4b partial');

    // 4c: Solo December (both posted-unpaid and unposted) with multi-payer M01 & M02.
    const orgSoloDec = await createCaseOrg('Inv Pack8 Solo Dec Org');
    const sdE1 = randomUUID();
    const sdE2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $4, 'PIT Solo Dec Emp A', 'active', $5),
         ($1, $3, $4, 'PIT Solo Dec Emp B', 'active', $5)`,
      [orgSoloDec.orgId, sdE1, sdE2, orgSoloDec.entityId, orgSoloDec.caseOwner],
    );
    await seedFrozenRun(
      orgSoloDec.orgId,
      orgSoloDec.entityId,
      '2026-01',
      [
        { employeeId: sdE1, pit: '1111111.00' },
        { employeeId: sdE2, pit: '2222222.00' },
      ],
      orgSoloDec.caseOwner,
    );
    await seedFrozenRun(
      orgSoloDec.orgId,
      orgSoloDec.entityId,
      '2026-02',
      [
        { employeeId: sdE1, pit: '1000000.00' },
        { employeeId: sdE2, pit: '2000000.00' },
      ],
      orgSoloDec.caseOwner,
    );
    await seedFrozenRun(
      orgSoloDec.orgId,
      orgSoloDec.entityId,
      '2026-12',
      [{ employeeId: sdE1, pit: '543219.00' }],
      orgSoloDec.caseOwner,
    );

    const assertSoloDecProtected = (res: HrVyOpsDispatchResult, label: string) => {
      const p = expectPack8(res);
      assertPack8MoneyStrings(p, label);
      expect(p.glAvailable).toBe(true);
      expect(p.totalsSuppressed).toBe(false);
      expect(p.totals.expectedTotalPit).toBe('6876552');
      expect(p.totals.gl3335OpeningCredit).toBeNull();
      expect(p.totals.gl3335OpeningDebit).toBeNull();
      expect(p.totals.gl3335AnnualCredit).toBeNull();
      expect(p.totals.gl3335AnnualDebit).toBeNull();
      expect(p.totals.gl3335ClosingCredit).toBeNull();
      expect(p.totals.gl3335ClosingDebit).toBeNull();
      expect(p.totals.annualDelta).toBeNull();
      expect(p.totals.unpaidRemaining).toBeNull();
      assertMonthSuppressedNull(p, '2026-12', label);
      assertNoSecrets(res, ['543219'], label);
    };

    const soloDecUnpaidRt = makeStaticGlRuntime({
      '2026': { openingCredit: '0', credit: '6876552', debit: '6333333', closingCredit: '543219' },
      '2026-01': { openingCredit: '0', credit: '3333333', debit: '3333333', closingCredit: '0' },
      '2026-02': { openingCredit: '0', credit: '3000000', debit: '3000000', closingCredit: '0' },
      '2026-12': { openingCredit: '0', credit: '543219', debit: '0', closingCredit: '543219' },
    });
    assertSoloDecProtected(
      await soloDecUnpaidRt.execute<HrVyOpsDispatchResult>(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'pit_annual_reconcile_pack', month: MONTH },
        {
          actor: asUser(orgSoloDec.caseOwner),
          orgId: orgSoloDec.orgId,
          idempotencyKey: `inv-p8-c4c1-${randomUUID().slice(0, 8)}`,
        },
      ),
      'Case 4c unpaid',
    );

    const soloDecUnpostedRt = makeStaticGlRuntime({
      '2026': { openingCredit: '0', credit: '6333333', debit: '6333333', closingCredit: '0' },
      '2026-01': { openingCredit: '0', credit: '3333333', debit: '3333333', closingCredit: '0' },
      '2026-02': { openingCredit: '0', credit: '3000000', debit: '3000000', closingCredit: '0' },
      '2026-12': { openingCredit: '0', credit: '0', debit: '0', closingCredit: '0' },
    });
    assertSoloDecProtected(
      await soloDecUnpostedRt.execute<HrVyOpsDispatchResult>(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'pit_annual_reconcile_pack', month: MONTH },
        {
          actor: asUser(orgSoloDec.caseOwner),
          orgId: orgSoloDec.orgId,
          idempotencyKey: `inv-p8-c4c2-${randomUUID().slice(0, 8)}`,
        },
      ),
      'Case 4c unposted',
    );
  }, 60_000);

  it('Case 5: enforces snapshot consistency, partial/stale GL guards, remittance boundaries, and all-prior-year opening balance guards (#14220)', async () => {
    // 5a: Snapshot consistency between PIT totals and contributor counts under READ COMMITTED.
    const orgSnap = await createCaseOrg('Inv Pack8 Snapshot Org');
    const snapCon1 = randomUUID();
    const snapCon2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor (org_id, id, legal_entity_id, display_name, residency_status, status, created_by)
       VALUES
         ($1, $2, $4, 'PIT Snap Con A', 'resident', 'active', $5),
         ($1, $3, $4, 'PIT Snap Con B', 'resident', 'active', $5)`,
      [orgSnap.orgId, snapCon1, snapCon2, orgSnap.entityId, orgSnap.caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor_payout
         (org_id, id, legal_entity_id, contractor_id, payout_month, payout_date, description,
          cost_function, gross_amount, pit_rate, pit_amount, net_amount, status, approved_by, approved_at, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-04', '2026-04-10'::date, 'Consulting A',
          'admin', 5000000, 0.1, 500000, 4500000, 'approved', $5, pg_catalog.now(), $5)`,
      [orgSnap.orgId, randomUUID(), orgSnap.entityId, snapCon1, orgSnap.caseOwner],
    );
    let injectedConcurrentPayout = false;
    const snapRt = makeGlRuntime(async (period) => {
      if (!injectedConcurrentPayout && period === '2026') {
        injectedConcurrentPayout = true;
        await adminPool.query(
          `INSERT INTO ludy_hr.contractor_payout
             (org_id, id, legal_entity_id, contractor_id, payout_month, payout_date, description,
              cost_function, gross_amount, pit_rate, pit_amount, net_amount, status, approved_by, approved_at, created_by)
           VALUES
             ($1, $2, $3, $4, '2026-04', '2026-04-20'::date, 'Consulting B',
              'admin', 9000000, 0.1, 900000, 8100000, 'approved', $5, pg_catalog.now(), $5)`,
          [orgSnap.orgId, randomUUID(), orgSnap.entityId, snapCon2, orgSnap.caseOwner],
        );
      }
      const isApr = period === '2026-04' || period === '2026';
      return {
        openingCredit: '0',
        debit: isApr ? '1400000' : '0',
        credit: isApr ? '1400000' : '0',
        closingCredit: '0',
      };
    });
    const snapPack = expectPack8(
      await snapRt.execute<HrVyOpsDispatchResult>(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'pit_annual_reconcile_pack', month: MONTH },
        {
          actor: asUser(orgSnap.caseOwner),
          orgId: orgSnap.orgId,
          idempotencyKey: `inv-p8-c5a-${randomUUID().slice(0, 8)}`,
        },
      ),
    );
    expect(injectedConcurrentPayout).toBe(true);
    assertPack8MoneyStrings(snapPack, 'Case 5a');
    expect(snapPack.totalsSuppressed).toBe(false);
    expect(snapPack.status).toBe('matched');
    expect(snapPack.discrepancies.matchedMonths).toBe(1);
    expect(snapPack.totals.contractorPitTotal).toBe('1400000');
    expect(snapPack.totals.expectedTotalPit).toBe('1400000');
    expect(snapPack.totals.annualDelta).toBe('0');
    const aprSnap = snapPack.months.find((m) => m.month === '2026-04')!;
    expect(aprSnap).toMatchObject({
      suppressed: false,
      contractorPit: '1400000',
      expectedPit: '1400000',
      delta: '0',
      status: 'matched',
    });

    // 5b: Partial posting subset leak guard.
    const partialPostRes = await makeStaticGlRuntime({
      '2026': { openingCredit: '0', credit: '500000', debit: '500000', closingCredit: '0' },
      '2026-04': { openingCredit: '0', credit: '500000', debit: '500000', closingCredit: '0' },
    }).execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month: MONTH },
      {
        actor: asUser(orgSnap.caseOwner),
        orgId: orgSnap.orgId,
        idempotencyKey: `inv-p8-c5b-${randomUUID().slice(0, 8)}`,
      },
    );
    const partialPostPack = expectPack8(partialPostRes);
    assertPack8MoneyStrings(partialPostPack, 'Case 5b');
    expect(partialPostPack.status).toBe('mismatch');
    expect(partialPostPack.discrepancies.mismatchMonths).toBe(1);
    expect(partialPostPack.totals.expectedTotalPit).toBe('1400000');
    expect(partialPostPack.totals.gl3335AnnualCredit).toBeNull();
    expect(partialPostPack.totals.gl3335AnnualDebit).toBeNull();
    expect(partialPostPack.totals.annualDelta).toBeNull();
    expect(partialPostPack.totals.unpaidRemaining).toBeNull();
    const aprPartial = partialPostPack.months.find((m) => m.month === '2026-04')!;
    expect(aprPartial.status).toBe('mismatch');
    expect(aprPartial.gl3335Credit).toBeNull();
    expect(aprPartial.gl3335Debit).toBeNull();
    expect(aprPartial.delta).toBeNull();
    assertNoSecrets(partialPostRes, ['500000', '900000'], 'Case 5b');

    // 5c: Race with stale GL credit (A=500k posted, B=900k commits mid-run).
    const orgStale = await createCaseOrg('Inv Pack8 Stale GL Race Org');
    const sgCon1 = randomUUID();
    const sgCon2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor (org_id, id, legal_entity_id, display_name, residency_status, status, created_by)
       VALUES
         ($1, $2, $4, 'PIT SG Con A', 'resident', 'active', $5),
         ($1, $3, $4, 'PIT SG Con B', 'resident', 'active', $5)`,
      [orgStale.orgId, sgCon1, sgCon2, orgStale.entityId, orgStale.caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor_payout
         (org_id, id, legal_entity_id, contractor_id, payout_month, payout_date, description,
          cost_function, gross_amount, pit_rate, pit_amount, net_amount, status, approved_by, approved_at, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-04', '2026-04-10'::date, 'Consulting A',
          'admin', 5000000, 0.1, 500000, 4500000, 'approved', $5, pg_catalog.now(), $5)`,
      [orgStale.orgId, randomUUID(), orgStale.entityId, sgCon1, orgStale.caseOwner],
    );
    let injectedStaleRace = false;
    const staleGlRes = await makeGlRuntime(async (period) => {
      if (!injectedStaleRace && period === '2026') {
        injectedStaleRace = true;
        await adminPool.query(
          `INSERT INTO ludy_hr.contractor_payout
             (org_id, id, legal_entity_id, contractor_id, payout_month, payout_date, description,
              cost_function, gross_amount, pit_rate, pit_amount, net_amount, status, approved_by, approved_at, created_by)
           VALUES
             ($1, $2, $3, $4, '2026-04', '2026-04-20'::date, 'Consulting B',
              'admin', 9000000, 0.1, 900000, 8100000, 'approved', $5, pg_catalog.now(), $5)`,
          [orgStale.orgId, randomUUID(), orgStale.entityId, sgCon2, orgStale.caseOwner],
        );
      }
      const isApr = period === '2026-04' || period === '2026';
      return {
        openingCredit: '0',
        debit: isApr ? '500000' : '0',
        credit: isApr ? '500000' : '0',
        closingCredit: '0',
      };
    }).execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month: MONTH },
      {
        actor: asUser(orgStale.caseOwner),
        orgId: orgStale.orgId,
        idempotencyKey: `inv-p8-c5c-${randomUUID().slice(0, 8)}`,
      },
    );
    expect(injectedStaleRace).toBe(true);
    const staleGlPack = expectPack8(staleGlRes);
    assertPack8MoneyStrings(staleGlPack, 'Case 5c');
    expect(staleGlPack.status).toBe('mismatch');
    expect(staleGlPack.totals.expectedTotalPit).toBe('1400000');
    expect(staleGlPack.totals.gl3335AnnualCredit).toBeNull();
    expect(staleGlPack.totals.annualDelta).toBeNull();
    expect(staleGlPack.months.find((m) => m.month === '2026-04')!.gl3335Credit).toBeNull();
    assertNoSecrets(staleGlRes, ['500000', '900000'], 'Case 5c');

    // 5d: Stale annual GL credit (500k) while April monthly GL credit is up to date (1.4M).
    const staleAnnualRes = await makeStaticGlRuntime({
      '2026': { openingCredit: '0', credit: '500000', debit: '500000', closingCredit: '0' },
      '2026-04': { openingCredit: '0', credit: '1400000', debit: '1400000', closingCredit: '0' },
    }).execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month: MONTH },
      {
        actor: asUser(orgSnap.caseOwner),
        orgId: orgSnap.orgId,
        idempotencyKey: `inv-p8-c5d-${randomUUID().slice(0, 8)}`,
      },
    );
    const staleAnnualPack = expectPack8(staleAnnualRes);
    assertPack8MoneyStrings(staleAnnualPack, 'Case 5d');
    expect(staleAnnualPack.totals.gl3335AnnualCredit).toBeNull();
    expect(staleAnnualPack.totals.annualDelta).toBeNull();
    expect(staleAnnualPack.months.find((m) => m.month === '2026-04')!.gl3335Credit).toBeNull();
    assertNoSecrets(staleAnnualRes, ['500000', '900000'], 'Case 5d');

    // 5e: Partial debit subset (credit 1.4M, debit 500k).
    const partialDebitRes = await makeStaticGlRuntime({
      '2026': { openingCredit: '0', credit: '1400000', debit: '500000', closingCredit: '900000' },
      '2026-04': { openingCredit: '0', credit: '1400000', debit: '500000', closingCredit: '900000' },
    }).execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month: MONTH },
      {
        actor: asUser(orgSnap.caseOwner),
        orgId: orgSnap.orgId,
        idempotencyKey: `inv-p8-c5e-${randomUUID().slice(0, 8)}`,
      },
    );
    const partialDebitPack = expectPack8(partialDebitRes);
    assertPack8MoneyStrings(partialDebitPack, 'Case 5e');
    expect(partialDebitPack.status).toBe('partial_payment');
    expect(partialDebitPack.totals.gl3335AnnualCredit).toBe('1400000');
    expect(partialDebitPack.totals.gl3335AnnualDebit).toBeNull();
    expect(partialDebitPack.totals.gl3335ClosingCredit).toBeNull();
    expect(partialDebitPack.totals.gl3335ClosingDebit).toBeNull();
    expect(partialDebitPack.totals.unpaidRemaining).toBeNull();
    expect(partialDebitPack.months.find((m) => m.month === '2026-04')!.gl3335Debit).toBeNull();
    assertNoSecrets(partialDebitRes, ['500000', '900000'], 'Case 5e');

    // 5f: Debit against unposted month on a valid cumulative debit boundary (isolates hasUnpostedDebit).
    // M03 (safe 2 employees, 500k) is posted so allowedDebitBoundaries = {'0', '500000'}.
    // M04 (safe 2 employees, 900k) is unposted (credit = 0) with debit = 500k, hitting the valid
    // boundary while isolating hasUnpostedDebit independently of hasSplitOrPartialDebit/hasAnnualPartialDebit.
    const orgUnpostDeb = await createCaseOrg('Inv Pack8 Unposted Debit Org');
    const udE1 = randomUUID();
    const udE2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $4, 'PIT UD Emp A', 'active', $5),
         ($1, $3, $4, 'PIT UD Emp B', 'active', $5)`,
      [orgUnpostDeb.orgId, udE1, udE2, orgUnpostDeb.entityId, orgUnpostDeb.caseOwner],
    );
    await seedFrozenRun(
      orgUnpostDeb.orgId,
      orgUnpostDeb.entityId,
      '2026-03',
      [
        { employeeId: udE1, pit: '210000.00' },
        { employeeId: udE2, pit: '290000.00' },
      ],
      orgUnpostDeb.caseOwner,
    );
    await seedFrozenRun(
      orgUnpostDeb.orgId,
      orgUnpostDeb.entityId,
      '2026-04',
      [
        { employeeId: udE1, pit: '370000.00' },
        { employeeId: udE2, pit: '530000.00' },
      ],
      orgUnpostDeb.caseOwner,
    );
    const unpostedDebitRes = await makeStaticGlRuntime({
      '2026': { openingCredit: '0', credit: '500000', debit: '500000', closingCredit: '0' },
      '2026-03': { openingCredit: '0', credit: '500000', debit: '0', closingCredit: '500000' },
      '2026-04': { openingCredit: '500000', credit: '0', debit: '500000', closingCredit: '0' },
    }).execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month: MONTH },
      {
        actor: asUser(orgUnpostDeb.caseOwner),
        orgId: orgUnpostDeb.orgId,
        idempotencyKey: `inv-p8-c5f-${randomUUID().slice(0, 8)}`,
      },
    );
    const unpostedDebitPack = expectPack8(unpostedDebitRes);
    assertPack8MoneyStrings(unpostedDebitPack, 'Case 5f');
    expect(unpostedDebitPack.status).toBe('mismatch');
    expect(unpostedDebitPack.totals.expectedTotalPit).toBe('1400000');
    expect(unpostedDebitPack.totals.gl3335AnnualCredit).toBe('500000');
    expect(unpostedDebitPack.totals.gl3335AnnualDebit).toBeNull();
    expect(unpostedDebitPack.totals.gl3335ClosingCredit).toBeNull();
    expect(unpostedDebitPack.totals.gl3335ClosingDebit).toBeNull();
    expect(unpostedDebitPack.totals.unpaidRemaining).toBeNull();
    expect(unpostedDebitPack.months.find((m) => m.month === '2026-03')!.gl3335Debit).toBeNull();
    expect(unpostedDebitPack.months.find((m) => m.month === '2026-04')!.gl3335Debit).toBeNull();
    assertNoSecrets(unpostedDebitRes, ['210000', '290000', '370000', '530000'], 'Case 5f');

    // 5g: Normal next-month remittance (safe cohort accrued M01, remitted in M02).
    const orgNormRemit = await createCaseOrg('Inv Pack8 Next-Month Remit Org');
    const nrE1 = randomUUID();
    const nrE2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $4, 'PIT NR Emp A', 'active', $5),
         ($1, $3, $4, 'PIT NR Emp B', 'active', $5)`,
      [orgNormRemit.orgId, nrE1, nrE2, orgNormRemit.entityId, orgNormRemit.caseOwner],
    );
    await seedFrozenRun(
      orgNormRemit.orgId,
      orgNormRemit.entityId,
      '2026-01',
      [
        { employeeId: nrE1, pit: '1000000.00' },
        { employeeId: nrE2, pit: '2000000.00' },
      ],
      orgNormRemit.caseOwner,
    );
    const normRemitPack = expectPack8(
      await makeStaticGlRuntime({
        '2026': { openingCredit: '0', credit: '3000000', debit: '3000000', closingCredit: '0' },
        '2026-01': { openingCredit: '0', credit: '3000000', debit: '0', closingCredit: '3000000' },
        '2026-02': { openingCredit: '3000000', credit: '0', debit: '3000000', closingCredit: '0' },
      }).execute<HrVyOpsDispatchResult>(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'pit_annual_reconcile_pack', month: MONTH },
        {
          actor: asUser(orgNormRemit.caseOwner),
          orgId: orgNormRemit.orgId,
          idempotencyKey: `inv-p8-c5g-${randomUUID().slice(0, 8)}`,
        },
      ),
    );
    assertPack8MoneyStrings(normRemitPack, 'Case 5g');
    expect(normRemitPack.status).toBe('matched');
    expect(normRemitPack.totals.gl3335AnnualCredit).toBe('3000000');
    expect(normRemitPack.totals.gl3335AnnualDebit).toBe('3000000');
    expect(normRemitPack.totals.gl3335ClosingCredit).toBe('0');
    expect(normRemitPack.totals.unpaidRemaining).toBe('0');
    expect(normRemitPack.months.find((m) => m.month === '2026-01')!.gl3335Debit).toBeNull();
    expect(normRemitPack.months.find((m) => m.month === '2026-02')!.gl3335Debit).toBe('3000000');

    // 5h: Split remittance across months (500k in M04, 900k in M05).
    const splitRemitRes = await makeStaticGlRuntime({
      '2026': { openingCredit: '0', credit: '1400000', debit: '1400000', closingCredit: '0' },
      '2026-04': { openingCredit: '0', credit: '1400000', debit: '500000', closingCredit: '900000' },
      '2026-05': { openingCredit: '900000', credit: '0', debit: '900000', closingCredit: '0' },
    }).execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month: MONTH },
      {
        actor: asUser(orgSnap.caseOwner),
        orgId: orgSnap.orgId,
        idempotencyKey: `inv-p8-c5h-${randomUUID().slice(0, 8)}`,
      },
    );
    const splitRemitPack = expectPack8(splitRemitRes);
    assertPack8MoneyStrings(splitRemitPack, 'Case 5h');
    expect(splitRemitPack.totals.gl3335AnnualDebit).toBeNull();
    expect(splitRemitPack.totals.gl3335ClosingCredit).toBeNull();
    expect(splitRemitPack.totals.unpaidRemaining).toBeNull();
    expect(splitRemitPack.months.find((m) => m.month === '2026-04')!.gl3335Debit).toBeNull();
    expect(splitRemitPack.months.find((m) => m.month === '2026-05')!.gl3335Debit).toBeNull();
    assertNoSecrets(splitRemitRes, ['500000', '900000'], 'Case 5h');

    // 5i: All-prior-year opening GL 3335 guard (year - 2 solo cohort, empty year - 1).
    const orgY2 = await createCaseOrg('Inv Pack8 Year-2 Solo Org');
    const y2E1 = randomUUID();
    const y2E2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $4, 'PIT Y2 Emp A', 'active', $5),
         ($1, $3, $4, 'PIT Y2 Emp B', 'active', $5)`,
      [orgY2.orgId, y2E1, y2E2, orgY2.entityId, orgY2.caseOwner],
    );
    await seedFrozenRun(
      orgY2.orgId,
      orgY2.entityId,
      '2024-06',
      [{ employeeId: y2E1, pit: '888888.00' }],
      orgY2.caseOwner,
    );
    await seedFrozenRun(
      orgY2.orgId,
      orgY2.entityId,
      '2026-01',
      [
        { employeeId: y2E1, pit: '1000000.00' },
        { employeeId: y2E2, pit: '2000000.00' },
      ],
      orgY2.caseOwner,
    );
    await seedFrozenRun(
      orgY2.orgId,
      orgY2.entityId,
      '2026-02',
      [
        { employeeId: y2E1, pit: '1200000.00' },
        { employeeId: y2E2, pit: '1800000.00' },
      ],
      orgY2.caseOwner,
    );
    const y2Res = await makeStaticGlRuntime({
      '2026': { openingCredit: '888888', credit: '6000000', debit: '6888888', closingCredit: '0' },
      '2026-01': {
        openingCredit: '888888',
        credit: '3000000',
        debit: '3888888',
        closingCredit: '0',
      },
      '2026-02': { openingCredit: '0', credit: '3000000', debit: '3000000', closingCredit: '0' },
    }).execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month: MONTH },
      {
        actor: asUser(orgY2.caseOwner),
        orgId: orgY2.orgId,
        idempotencyKey: `inv-p8-c5i-${randomUUID().slice(0, 8)}`,
      },
    );
    const y2Pack = expectPack8(y2Res);
    assertPack8MoneyStrings(y2Pack, 'Case 5i');
    expect(y2Pack.totals.expectedTotalPit).toBe('6000000');
    expect(y2Pack.totals.gl3335OpeningCredit).toBeNull();
    expect(y2Pack.totals.gl3335AnnualCredit).toBeNull();
    expect(y2Pack.totals.gl3335AnnualDebit).toBeNull();
    expect(y2Pack.totals.gl3335ClosingCredit).toBeNull();
    expect(y2Pack.totals.annualDelta).toBeNull();
    expect(y2Pack.totals.unpaidRemaining).toBeNull();
    expect(y2Pack.months.find((m) => m.month === '2026-01')!.gl3335Debit).toBeNull();
    assertNoSecrets(y2Res, ['888888'], 'Case 5i');

    // 5j: Non-zero opening GL 3335 with zero prior HR entries must suppress all GL totals.
    const orgUnprov = await createCaseOrg('Inv Pack8 Unproven Opening Org');
    const upE1 = randomUUID();
    const upE2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $4, 'PIT UP Emp A', 'active', $5),
         ($1, $3, $4, 'PIT UP Emp B', 'active', $5)`,
      [orgUnprov.orgId, upE1, upE2, orgUnprov.entityId, orgUnprov.caseOwner],
    );
    await seedFrozenRun(
      orgUnprov.orgId,
      orgUnprov.entityId,
      '2026-01',
      [
        { employeeId: upE1, pit: '1000000.00' },
        { employeeId: upE2, pit: '2000000.00' },
      ],
      orgUnprov.caseOwner,
    );
    const unprovRes = await makeStaticGlRuntime({
      '2026': { openingCredit: '444444', credit: '3000000', debit: '3444444', closingCredit: '0' },
      '2026-01': {
        openingCredit: '444444',
        credit: '3000000',
        debit: '3444444',
        closingCredit: '0',
      },
    }).execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month: MONTH },
      {
        actor: asUser(orgUnprov.caseOwner),
        orgId: orgUnprov.orgId,
        idempotencyKey: `inv-p8-c5j-${randomUUID().slice(0, 8)}`,
      },
    );
    const unprovPack = expectPack8(unprovRes);
    assertPack8MoneyStrings(unprovPack, 'Case 5j');
    expect(unprovPack.totals.expectedTotalPit).toBe('3000000');
    expect(unprovPack.totals.gl3335OpeningCredit).toBeNull();
    expect(unprovPack.totals.gl3335AnnualDebit).toBeNull();
    expect(unprovPack.totals.gl3335ClosingCredit).toBeNull();
    expect(unprovPack.months.find((m) => m.month === '2026-01')!.gl3335Debit).toBeNull();
    assertNoSecrets(unprovRes, ['444444'], 'Case 5j');

    // 5k: Safe year - 2 cohort, partial arrears settlement, and partial opening balance.
    const orgY2Safe = await createCaseOrg('Inv Pack8 Year-2 Safe Org');
    const ysE1 = randomUUID();
    const ysE2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $4, 'PIT Y2S Emp A', 'active', $5),
         ($1, $3, $4, 'PIT Y2S Emp B', 'active', $5)`,
      [orgY2Safe.orgId, ysE1, ysE2, orgY2Safe.entityId, orgY2Safe.caseOwner],
    );
    await seedFrozenRun(
      orgY2Safe.orgId,
      orgY2Safe.entityId,
      '2024-06',
      [
        { employeeId: ysE1, pit: '500000.00' },
        { employeeId: ysE2, pit: '600000.00' },
      ],
      orgY2Safe.caseOwner,
    );
    await seedFrozenRun(
      orgY2Safe.orgId,
      orgY2Safe.entityId,
      '2026-01',
      [
        { employeeId: ysE1, pit: '1000000.00' },
        { employeeId: ysE2, pit: '2000000.00' },
      ],
      orgY2Safe.caseOwner,
    );
    const y2SafePack = expectPack8(
      await makeStaticGlRuntime({
        '2026': { openingCredit: '1100000', credit: '3000000', debit: '4100000', closingCredit: '0' },
        '2026-01': {
          openingCredit: '1100000',
          credit: '3000000',
          debit: '4100000',
          closingCredit: '0',
        },
      }).execute<HrVyOpsDispatchResult>(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'pit_annual_reconcile_pack', month: MONTH },
        {
          actor: asUser(orgY2Safe.caseOwner),
          orgId: orgY2Safe.orgId,
          idempotencyKey: `inv-p8-c5k1-${randomUUID().slice(0, 8)}`,
        },
      ),
    );
    assertPack8MoneyStrings(y2SafePack, 'Case 5k safe');
    expect(y2SafePack.totals.gl3335OpeningCredit).toBe('1100000');
    expect(y2SafePack.totals.gl3335AnnualCredit).toBe('3000000');
    expect(y2SafePack.totals.gl3335AnnualDebit).toBe('4100000');

    const y2PartialArrearsRes = await makeStaticGlRuntime({
      '2026': {
        openingCredit: '1100000',
        credit: '3000000',
        debit: '3500000',
        closingCredit: '600000',
      },
      '2026-01': {
        openingCredit: '1100000',
        credit: '3000000',
        debit: '3500000',
        closingCredit: '600000',
      },
    }).execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month: MONTH },
      {
        actor: asUser(orgY2Safe.caseOwner),
        orgId: orgY2Safe.orgId,
        idempotencyKey: `inv-p8-c5k2-${randomUUID().slice(0, 8)}`,
      },
    );
    const y2PartialArrearsPack = expectPack8(y2PartialArrearsRes);
    expect(y2PartialArrearsPack.totals.gl3335AnnualDebit).toBeNull();
    expect(y2PartialArrearsPack.totals.gl3335ClosingCredit).toBeNull();
    expect(y2PartialArrearsPack.totals.unpaidRemaining).toBeNull();
    expect(y2PartialArrearsPack.months.find((m) => m.month === '2026-01')!.gl3335Debit).toBeNull();
    assertNoSecrets(y2PartialArrearsRes, ['600000', '3500000'], 'Case 5k partial arrears');

    const y2PartialOpenRes = await makeStaticGlRuntime({
      '2026': { openingCredit: '600000', credit: '3000000', debit: '3600000', closingCredit: '0' },
      '2026-01': {
        openingCredit: '600000',
        credit: '3000000',
        debit: '3600000',
        closingCredit: '0',
      },
    }).execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month: MONTH },
      {
        actor: asUser(orgY2Safe.caseOwner),
        orgId: orgY2Safe.orgId,
        idempotencyKey: `inv-p8-c5k3-${randomUUID().slice(0, 8)}`,
      },
    );
    const y2PartialOpenPack = expectPack8(y2PartialOpenRes);
    expect(y2PartialOpenPack.totals.gl3335OpeningCredit).toBeNull();
    expect(y2PartialOpenPack.totals.gl3335AnnualDebit).toBeNull();
    expect(y2PartialOpenPack.totals.gl3335ClosingCredit).toBeNull();
    expect(y2PartialOpenPack.months.find((m) => m.month === '2026-01')!.gl3335Debit).toBeNull();
    assertNoSecrets(y2PartialOpenRes, ['600000'], 'Case 5k partial opening');

    // 5l: Full 2025/2026 safe months keep routine December carryover visible.
    const orgFullYr = await createCaseOrg('Inv Pack8 Full Year Carryover Org');
    const fyE1 = randomUUID();
    const fyE2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $4, 'PIT FY Emp A', 'active', $5),
         ($1, $3, $4, 'PIT FY Emp B', 'active', $5)`,
      [orgFullYr.orgId, fyE1, fyE2, orgFullYr.entityId, orgFullYr.caseOwner],
    );
    for (let m = 1; m <= 12; m += 1) {
      const mm = String(m).padStart(2, '0');
      await seedFrozenRun(
        orgFullYr.orgId,
        orgFullYr.entityId,
        `2025-${mm}`,
        [
          { employeeId: fyE1, pit: '1000000.00' },
          { employeeId: fyE2, pit: '2000000.00' },
        ],
        orgFullYr.caseOwner,
      );
      await seedFrozenRun(
        orgFullYr.orgId,
        orgFullYr.entityId,
        `2026-${mm}`,
        [
          { employeeId: fyE1, pit: '1000000.00' },
          { employeeId: fyE2, pit: '2000000.00' },
        ],
        orgFullYr.caseOwner,
      );
    }
    const fullYrLedger: Record<string, LedgerPeriodValues> = {
      '2026': {
        openingCredit: '3000000',
        credit: '36000000',
        debit: '36000000',
        closingCredit: '3000000',
      },
    };
    for (let m = 1; m <= 12; m += 1) {
      const mm = String(m).padStart(2, '0');
      fullYrLedger[`2026-${mm}`] = {
        openingCredit: '3000000',
        credit: '3000000',
        debit: '3000000',
        closingCredit: '3000000',
      };
    }
    const fullYrPack = expectPack8(
      await makeStaticGlRuntime(fullYrLedger).execute<HrVyOpsDispatchResult>(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'pit_annual_reconcile_pack', month: MONTH },
        {
          actor: asUser(orgFullYr.caseOwner),
          orgId: orgFullYr.orgId,
          idempotencyKey: `inv-p8-c5l-${randomUUID().slice(0, 8)}`,
        },
      ),
    );
    assertPack8MoneyStrings(fullYrPack, 'Case 5l');
    expect(fullYrPack.glAvailable).toBe(true);
    expect(fullYrPack.status).toBe('matched');
    expect(fullYrPack.totals.gl3335OpeningCredit).toBe('3000000');
    expect(fullYrPack.totals.gl3335AnnualCredit).toBe('36000000');
    expect(fullYrPack.totals.gl3335AnnualDebit).toBe('36000000');
    expect(fullYrPack.totals.gl3335ClosingCredit).toBe('3000000');
    expect(fullYrPack.totals.unpaidRemaining).toBe('0');
    expect(fullYrPack.months.find((m) => m.month === '2026-01')!.gl3335Debit).toBe('3000000');
    expect(fullYrPack.months.find((m) => m.month === '2026-12')!.gl3335Debit).toBe('3000000');
  }, 120_000);

  it('Case 6: denies member, viewer, cross-admin, NULL owner, company/member MCP, member_vy, cross-org entity, isolates same-org entities, and stages generic zero-count EN reminder only when requested', async () => {
    const { orgId, entityId: entityA1, caseOwner: owner } = await createCaseOrg(
      'Inv Pack8 RBAC Org',
    );
    const { entityId: otherEntityId } = await createCaseOrg('Inv Pack8 Other Org');
    const adminA = await mkUser('c6-admin-a');
    const adminB = await mkUser('c6-admin-b');
    const member = await mkUser('c6-member');
    const viewer = await mkUser('c6-viewer');
    const entityA2 = randomUUID();
    const companyGrantId = randomUUID();
    const memberGrantId = randomUUID();

    await adminPool.query(
      `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, is_default, created_by)
       VALUES ($1, $2, 'Inv Pack8 Branch 2', false, $3)`,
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
      `INSERT INTO ludy_kernel.agent_grant
         (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
       VALUES ($1, $2, $3, $4, 'Vy MCP', 'client.example.com', ARRAY['ludy.read'], $5, pg_catalog.now(), pg_catalog.now() + interval '30 days', $3, 'company')`,
      [orgId, companyGrantId, owner, `client-${companyGrantId}`, `oauth-${companyGrantId}`],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.agent_grant
         (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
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
        { kind: 'pit_annual_reconcile_pack', month: MONTH },
        { actor: asUser(member), orgId, idempotencyKey: `inv-p8-mem-${randomUUID().slice(0, 8)}` },
      ),
      403,
    );
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'pit_annual_reconcile_pack', month: MONTH },
        { actor: asUser(viewer), orgId, idempotencyKey: `inv-p8-vw-${randomUUID().slice(0, 8)}` },
      ),
      403,
    );

    // Cross-admin (403) and NULL owner (409)
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'pit_annual_reconcile_pack', month: MONTH, expectedOwnerUserId: adminA },
        { actor: asUser(adminB), orgId, idempotencyKey: `inv-p8-xa-${randomUUID().slice(0, 8)}` },
      ),
      403,
      'FORBIDDEN',
    );
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'pit_annual_reconcile_pack', month: MONTH, expectedOwnerUserId: null },
        {
          actor: asUser(adminA),
          orgId,
          idempotencyKey: `inv-p8-null-${randomUUID().slice(0, 8)}`,
        },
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
        { kind: 'pit_annual_reconcile_pack', month: MONTH },
        {
          actor: companyMcp(owner, companyGrantId),
          orgId,
          idempotencyKey: `inv-p8-cmcp-${randomUUID().slice(0, 8)}`,
        },
      ),
      403,
      'FORBIDDEN',
    );
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'pit_annual_reconcile_pack', month: MONTH },
        {
          actor: memberMcp(owner, memberGrantId),
          orgId,
          idempotencyKey: `inv-p8-mmcp-${randomUUID().slice(0, 8)}`,
        },
      ),
      403,
      'FORBIDDEN',
    );

    // Real member_vy agent context sealed closed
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
        kind: 'pit_annual_reconcile_pack',
        month: MONTH,
      }),
      403,
    );

    // Cross-org entity refused cleanly with 404
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'pit_annual_reconcile_pack', month: MONTH, legalEntityId: otherEntityId },
        { actor: asUser(owner), orgId, idempotencyKey: `inv-p8-xorg-${randomUUID().slice(0, 8)}` },
      ),
      404,
      'HR_LEGAL_ENTITY_NOT_FOUND',
    );

    // Same-org multi-entity isolation: entityA1 safe (2 employees), entityA2 solo (1 employee).
    const eA1a = randomUUID();
    const eA1b = randomUUID();
    const eA2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $5, 'Entity A1 Emp A 14484', 'active', $7),
         ($1, $3, $5, 'Entity A1 Emp B 14484', 'active', $7),
         ($1, $4, $6, 'Entity A2 Solo Emp 14484', 'active', $7)`,
      [orgId, eA1a, eA1b, eA2, entityA1, entityA2, owner],
    );
    await seedFrozenRun(
      orgId,
      entityA1,
      '2026-05',
      [
        { employeeId: eA1a, pit: '1000000.00' },
        { employeeId: eA1b, pit: '2000000.00' },
      ],
      owner,
    );
    await seedFrozenRun(
      orgId,
      entityA2,
      '2026-05',
      [{ employeeId: eA2, pit: '838383.00' }],
      owner,
    );

    const taskCountBefore = (
      await adminPool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM ludy_kernel.task WHERE org_id = $1`,
        [orgId],
      )
    ).rows[0]!.cnt;

    const resA1 = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month: MONTH, legalEntityId: entityA1 },
      { actor: asUser(adminA), orgId, idempotencyKey: `inv-p8-e1-${randomUUID().slice(0, 8)}` },
    );
    const packA1 = expectPack8(resA1);
    assertPack8MoneyStrings(packA1, 'Case 6 entityA1');
    expect(resA1.legalEntityId).toBe(entityA1);
    expect(resA1.stagedTaskIds).toEqual([]);
    expect(packA1.totalsSuppressed).toBe(false);
    expect(packA1.totals.expectedTotalPit).toBe('3000000');
    assertNoSecrets(
      resA1,
      ['838383', 'Entity A2 Solo Emp 14484', eA1a, eA1b, eA2, 'Inv Pack8 Branch 2'],
      'Case 6 entityA1 isolation',
    );

    const resA2NoTask = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month: MONTH, legalEntityId: entityA2 },
      { actor: asUser(adminA), orgId, idempotencyKey: `inv-p8-e2-${randomUUID().slice(0, 8)}` },
    );
    const packA2NoTask = expectPack8(resA2NoTask);
    assertPack8MoneyStrings(packA2NoTask, 'Case 6 entityA2 no-task');
    expect(resA2NoTask.legalEntityId).toBe(entityA2);
    expect(resA2NoTask.stagedTaskIds).toEqual([]);
    expect(packA2NoTask.totalsSuppressed).toBe(true);
    expect(packA2NoTask.totals).toEqual(NULL_TOTALS);
    assertNoSecrets(
      resA2NoTask,
      [
        '838383',
        '3000000',
        'Entity A1 Emp A 14484',
        'Entity A1 Emp B 14484',
        'Entity A2 Solo Emp 14484',
        'Inv Pack8 Branch 2',
        eA1a,
        eA1b,
        eA2,
      ],
      'Case 6 entityA2 isolation',
    );

    const taskCountAfterNoStage = (
      await adminPool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM ludy_kernel.task WHERE org_id = $1`,
        [orgId],
      )
    ).rows[0]!.cnt;
    expect(taskCountAfterNoStage).toBe(taskCountBefore);

    // stageTasks: true with language: 'en' creates strictly one generic zero-count EN reminder.
    const resA2En = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'pit_annual_reconcile_pack',
        month: MONTH,
        legalEntityId: entityA2,
        stageTasks: true,
        language: 'en',
      },
      { actor: asUser(adminA), orgId, idempotencyKey: `inv-p8-e2-en-${randomUUID().slice(0, 8)}` },
    );
    expect(resA2En.stagedTaskIds).toHaveLength(1);
    await assertGenericZeroCountTask(
      orgId,
      resA2En.stagedTaskIds[0]!,
      ['838383', '3000000', 'Entity A2 Solo Emp 14484', 'Entity A1 Emp A 14484', eA2],
      'Case 6 staged EN task',
    );
  }, 60_000);
});
