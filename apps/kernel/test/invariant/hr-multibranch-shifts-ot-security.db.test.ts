// SPDX-License-Identifier: AGPL-3.0-only
// Stage 38A S38A-5 (#9865, docs/plan/payroll.md section 36):
// Self-contained PostgreSQL 17 security invariant suite for multi-branch shift operations:
// 1. Cross-org (orgA vs orgB) and legal-entity (leA vs leAOther) RLS isolation on ludy_hr.work_location
//    and ludy_hr.shift_staffing_target, plus write-guard and DELETE fail-closed guarantees.
// 2. mcp_sealed_closed and member_vy_sealed_closed enforcement (catalog + runtime) on both new tables,
//    plus SECURITY DEFINER pg_proc hardening of ludy_hr.is_active_location_manager.
// 3. Branch Manager RBAC (is_active_location_manager): own-branch shift/staffing/open-slot management,
//    fail-closed cross-branch and unmanaged departmentId refusals (403), and zero salary/wage/VND labor cost
//    leakage via hr.branch.summary.get or direct tenant DB queries (owner/admin receives decimal.js VND cost).
// 4. Vietnam Labor Code 2019 Art. 107 deterministic OT cap checks (daily > 12h combined, monthly >= 80% / > 40h,
//    annual 200h/300h) with decimal.js precision both purely and end-to-end on PG17.
// 5. Cross-branch open-slot eligibility, advisory-locked slot capacity under concurrent approvals, Art. 109
//    < 12h rest guard, PDPL content-free notification / ludy_messenger payloads, and Ly deterministic llmCost: 0
//    coverage/OT alerts working identically with AI off and requiring human approval.
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrActionFeedResult,
  HrAttendanceLogView,
  HrBranchSummaryResult,
  HrDepartmentWritten,
  HrOvertimeActionResult,
  HrSelfOvertimePreviewResult,
  HrSelfOvertimeSubmitResult,
  HrSelfShiftOpenClaimResult,
  HrSelfShiftOpenSlotListResult,
  HrShiftAssignmentView,
  HrShiftCoverageBranchGapsResult,
  HrShiftOpenClaimDecisionResult,
  HrShiftOpenSlotView,
  HrShiftScheduleAiResult,
  HrShiftStaffingTargetListResult,
  HrShiftStaffingTargetView,
  HrShiftTemplateSeedResult,
  HrWorkLocationView,
  HrWritten,
  MessengerChannelView,
  MessengerMessageListResult,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
} from '@ludy/kernel-runtime';
import {
  evaluateLaborCodeArt107Caps,
  hrCommands,
  hrQueries,
  type HrShiftScheduleAiSource,
} from '@ludy/mod-hr';
import { messengerCommands, messengerQueries } from '@ludy/mod-messenger';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import { runHrChatJob } from '../../src/hr-chat-job.ts';
import {
  HrChatSaveBudget,
  HrChatTestBudget,
  saveHrChatChannel,
  type HrChatDeps,
} from '../../src/hr-chat-save.ts';
import {
  checkHrShiftScheduleWithLy,
  hrShiftScheduleAi,
  type HrShiftScheduleAiPorts,
} from '../../src/hr-shift-schedule-ai.ts';
import { createSessionStatusSource } from '../../src/sessions.ts';
import {
  createDbPool,
  createRawPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const CANARY_NAME_Q1 = 'Nguyen Van CanaryQ1';
const CANARY_NAME_FLOATER_A = 'Tran Thi CanaryFloaterA';
const CANARY_NAME_FLOATER_B = 'Pham Van CanaryFloaterB';
const CANARY_NAME_NON_FLOATER = 'Le Van CanaryNoFloat';
const CANARY_WAGE_Q1 = '20800000'; // 20,800,000 / 208h = 100,000 VND/h
const CANARY_WAGE_Q7 = '15600000'; // 15,600,000 / 208h = 75,000 VND/h

const FORBIDDEN_PDPL_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'canary employee name', pattern: /CanaryQ1|CanaryFloaterA|CanaryFloaterB|CanaryNoFloat/i },
  { label: 'canary wage figure', pattern: /20800000|15600000|20[.,]800[.,]000|15[.,]600[.,]000/ },
  { label: 'VND currency marker', pattern: /\bVND\b|₫/i },
  { label: 'salary or wage field name', pattern: /\b(base_wage|baseWage|hourly_rate|hourlyRate|laborCost|estimatedNormalCostVnd|estimatedOvertimeCostVnd|estimatedTotalLaborCostVnd)\b/i },
];

function assertPdplContentFree(label: string, payload: unknown): void {
  const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
  for (const check of FORBIDDEN_PDPL_PATTERNS) {
    expect(serialized, `${label} leaked ${check.label}`).not.toMatch(check.pattern);
  }
}

function assertZeroSalaryFields(label: string, payload: unknown): void {
  const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
  expect(serialized, `${label} leaked laborCost`).not.toMatch(
    /"laborCost"|labor_cost|estimatedNormalCostVnd|estimatedOvertimeCostVnd|estimatedTotalLaborCostVnd|base_wage|baseWage|hourly_rate|hourlyRate|20800000|15600000/i,
  );
}

suite('HR Stage 38A S38A-5 Multi-Branch Shift RBAC, Salary Isolation, Art. 107 OT Caps & PDPL Invariants (#9865)', () => {
  const dbName = `ludy_inv_hr38a5_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers;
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
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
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
    expectedCode: string,
    label?: string,
  ): Promise<void> {
    await client.query('SAVEPOINT inv_sp');
    try {
      await expect(client.query(sqlText, [...params]), label).rejects.toMatchObject({ code: expectedCode });
    } finally {
      await client.query('ROLLBACK TO SAVEPOINT inv_sp');
      await client.query('RELEASE SAVEPOINT inv_sp');
    }
  }

  async function setupOrg(label: string) {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr38a5-inv',
        subject: `${label}-${role}-${tag}`,
        email: `${label}-${role}-${tag}@hr38a5.test`,
        name,
      });

    const owner = await person('owner', 'Chu Doanh Nghiep');
    const admin = await person('admin', 'Quan Tri Nhan Su');
    const mgrQ1 = await person('mgrq1', 'Quan Ly Quan 1');
    const mgrQ7 = await person('mgrq7', 'Quan Ly Quan 7');
    const staffQ1 = await person('staffq1', CANARY_NAME_Q1);
    const floaterA = await person('floatera', CANARY_NAME_FLOATER_A);
    const floaterB = await person('floaterb', CANARY_NAME_FLOATER_B);
    const nonFloater = await person('nonfloater', CANARY_NAME_NON_FLOATER);
    const viewer = await person('viewer', 'Nguoi Xem');

    const { orgId, slug } = await createOrg(rt, asUser(owner), `Cty Inv38A5 ${label} ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'member'),
              ($1, $5, 'member'),
              ($1, $6, 'member'),
              ($1, $7, 'member'),
              ($1, $8, 'member'),
              ($1, $9, 'viewer')`,
      [orgId, admin, mgrQ1, mgrQ7, staffQ1, floaterA, floaterB, nonFloater, viewer],
    );

    const leDefault = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown,
      actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(userId),
    ) => rt.execute<O>(name, input, { actor, orgId });

    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });

    return {
      orgId,
      slug,
      leDefault,
      owner,
      admin,
      mgrQ1,
      mgrQ7,
      staffQ1,
      floaterA,
      floaterB,
      nonFloater,
      viewer,
      exec,
      query,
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

    const rtOpts = {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    };
    rt = new Runtime(createDb(appPool), rtOpts).register({
      commands: [...kernelCommands, ...hrCommands, ...messengerCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries, ...messengerQueries],
    });
    workerRt = new Runtime(createDb(workerPool), {
      manifests: TEST_MANIFESTS,
      subjectVault,
      readAuditKey: randomBytes(32),
    }).register({
      commands: [...kernelCommands, ...hrCommands, ...messengerCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries, ...messengerQueries],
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

  it('enforces cross-org & legal-entity RLS, mcp/member_vy sealed-closed policies, and is_active_location_manager hardening', async () => {
    const orgA = await setupOrg('orgA');
    const orgB = await setupOrg('orgB');

    // Create a second legal entity (leAOther) inside orgA
    const leA = orgA.leDefault;
    const leAOther = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Phap nhan phu Mien Bac', 'branch', $2) RETURNING id`,
        [orgA.orgId, orgA.owner],
      )
    ).rows[0]!.id;

    // Seed shift templates in leA, leAOther, and orgB
    const seededA = await orgA.exec<HrShiftTemplateSeedResult>(orgA.admin, 'hr.shift.template.seed_defaults', {
      legalEntityId: leA,
    });
    const seededAOther = await orgA.exec<HrShiftTemplateSeedResult>(orgA.admin, 'hr.shift.template.seed_defaults', {
      legalEntityId: leAOther,
    });
    const seededB = await orgB.exec<HrShiftTemplateSeedResult>(orgB.admin, 'hr.shift.template.seed_defaults', {
      legalEntityId: orgB.leDefault,
    });
    const tplA = seededA.templates.find((t) => t.code === 'CA_SANG')!;
    const tplAOther = seededAOther.templates.find((t) => t.code === 'CA_SANG')!;
    const tplB = seededB.templates.find((t) => t.code === 'CA_SANG')!;

    // Create work locations & staffing targets in orgA/leA, orgA/leAOther, and orgB
    const locA = await orgA.exec<HrWorkLocationView>(orgA.owner, 'hr.workLocation.create', {
      legalEntityId: leA,
      code: 'CN-LEA',
      name: 'Chi nhanh Phap Nhan A',
      managerUserId: orgA.mgrQ1,
    });
    const locAOther = await orgA.exec<HrWorkLocationView>(orgA.owner, 'hr.workLocation.create', {
      legalEntityId: leAOther,
      code: 'CN-LEB',
      name: 'Chi nhanh Phap Nhan Phu',
      managerUserId: orgA.mgrQ7,
    });
    const locB = await orgB.exec<HrWorkLocationView>(orgB.owner, 'hr.workLocation.create', {
      legalEntityId: orgB.leDefault,
      code: 'CN-ORGB',
      name: 'Chi nhanh Org B',
      managerUserId: orgB.mgrQ1,
    });

    const targetA = await orgA.exec<HrShiftStaffingTargetView>(orgA.admin, 'hr.shift.staffingTarget.upsert', {
      legalEntityId: leA,
      workLocationId: locA.id,
      shiftTemplateId: tplA.id,
      dayOfWeek: 1,
      minHeadcount: 2,
      targetHeadcount: 3,
    });
    const targetAOther = await orgA.exec<HrShiftStaffingTargetView>(orgA.admin, 'hr.shift.staffingTarget.upsert', {
      legalEntityId: leAOther,
      workLocationId: locAOther.id,
      shiftTemplateId: tplAOther.id,
      dayOfWeek: 1,
      minHeadcount: 1,
      targetHeadcount: 2,
    });
    const targetB = await orgB.exec<HrShiftStaffingTargetView>(orgB.admin, 'hr.shift.staffingTarget.upsert', {
      legalEntityId: orgB.leDefault,
      workLocationId: locB.id,
      shiftTemplateId: tplB.id,
      dayOfWeek: 1,
      minHeadcount: 1,
      targetHeadcount: 2,
    });

    // 1a. Cross-org RLS isolation: orgB owner sees 0 rows of orgA and cannot mutate orgA
    await withTenantCtx(
      { v: 1, org: orgB.orgId, actor: 'user', user: orgB.owner, role: 'owner', le_scope: ['*'], flags: [] },
      async (c) => {
        const locs = await c.query<{ id: string }>(`SELECT id FROM ludy_hr.work_location WHERE org_id = $1`, [orgA.orgId]);
        expect(locs.rows).toEqual([]);
        const targets = await c.query<{ id: string }>(`SELECT id FROM ludy_hr.shift_staffing_target WHERE org_id = $1`, [orgA.orgId]);
        expect(targets.rows).toEqual([]);

        // Cross-org UPDATE affects 0 rows
        const updLoc = await c.query(
          `UPDATE ludy_hr.work_location SET name = 'Tampered' WHERE org_id = $1 AND id = $2`,
          [orgA.orgId, locA.id],
        );
        expect(updLoc.rowCount).toBe(0);
        const updTgt = await c.query(
          `UPDATE ludy_hr.shift_staffing_target SET min_headcount = 99 WHERE org_id = $1 AND id = $2`,
          [orgA.orgId, targetA.id],
        );
        expect(updTgt.rowCount).toBe(0);

        // Cross-org INSERT fails closed under tenant RLS (42501)
        await expectSqlRejects(
          c,
          `INSERT INTO ludy_hr.work_location (org_id, legal_entity_id, code, name, created_by)
           VALUES ($1, $2, 'X-ORG', 'Cross Org Forged', $3)`,
          [orgA.orgId, leA, orgB.owner],
          '42501',
          'cross-org work_location INSERT',
        );
        await expectSqlRejects(
          c,
          `INSERT INTO ludy_hr.shift_staffing_target
             (org_id, legal_entity_id, work_location_id, shift_template_id, min_headcount, target_headcount, created_by)
           VALUES ($1, $2, $3, $4, 1, 2, $5)`,
          [orgA.orgId, leA, locA.id, tplA.id, orgB.owner],
          '42501',
          'cross-org shift_staffing_target INSERT',
        );

        // Own orgB rows remain visible
        const ownLocs = await c.query<{ id: string }>(`SELECT id FROM ludy_hr.work_location WHERE org_id = $1`, [orgB.orgId]);
        expect(ownLocs.rows.map((r) => r.id)).toEqual([locB.id]);
        const ownTargets = await c.query<{ id: string }>(`SELECT id FROM ludy_hr.shift_staffing_target WHERE org_id = $1`, [orgB.orgId]);
        expect(ownTargets.rows.map((r) => r.id)).toEqual([targetB.id]);
      },
    );

    // 1b. Legal-entity (leA vs leAOther) RLS isolation inside orgA
    await withTenantCtx(
      { v: 1, org: orgA.orgId, actor: 'user', user: orgA.owner, role: 'owner', le_scope: [leA], flags: [] },
      async (c) => {
        const locs = await c.query<{ id: string }>(`SELECT id FROM ludy_hr.work_location WHERE org_id = $1`, [orgA.orgId]);
        expect(locs.rows.map((r) => r.id)).toEqual([locA.id]);
        const targets = await c.query<{ id: string }>(`SELECT id FROM ludy_hr.shift_staffing_target WHERE org_id = $1`, [orgA.orgId]);
        expect(targets.rows.map((r) => r.id)).toEqual([targetA.id]);

        // UPDATE targeting leAOther sees 0 rows; INSERT targeting leAOther rejected by le_scope WITH CHECK (42501)
        const updOther = await c.query(
          `UPDATE ludy_hr.work_location SET name = 'Cross LE Tamper' WHERE org_id = $1 AND id = $2`,
          [orgA.orgId, locAOther.id],
        );
        expect(updOther.rowCount).toBe(0);
        const updOtherTarget = await c.query(
          `UPDATE ludy_hr.shift_staffing_target SET min_headcount = 9 WHERE org_id = $1 AND id = $2`,
          [orgA.orgId, targetAOther.id],
        );
        expect(updOtherTarget.rowCount).toBe(0);
        await expectSqlRejects(
          c,
          `INSERT INTO ludy_hr.work_location (org_id, legal_entity_id, code, name, created_by)
           VALUES ($1, $2, 'X-LE', 'Cross LE Forged', $3)`,
          [orgA.orgId, leAOther, orgA.owner],
          '42501',
          'cross-LE work_location INSERT',
        );
        await expectSqlRejects(
          c,
          `INSERT INTO ludy_hr.shift_staffing_target
             (org_id, legal_entity_id, work_location_id, shift_template_id, min_headcount, target_headcount, created_by)
           VALUES ($1, $2, $3, $4, 1, 2, $5)`,
          [orgA.orgId, leAOther, locAOther.id, tplAOther.id, orgA.owner],
          '42501',
          'cross-LE shift_staffing_target INSERT',
        );
      },
    );

    // Positive + negative le_scope control on is_active_location_manager:
    // mgrQ1 manages locA in leA -> { a: true, other: false } under le_scope=[leA];
    // mgrQ7 manages locAOther in leAOther -> { a: false, other: false } under le_scope=[leA].
    await withTenantCtx(
      { v: 1, org: orgA.orgId, actor: 'user', user: orgA.mgrQ1, role: 'member', le_scope: [leA], flags: [] },
      async (c) => {
        const res = await c.query<{ a: boolean; other: boolean }>(
          `SELECT ludy_hr.is_active_location_manager($1::uuid, $2::uuid) AS a,
                  ludy_hr.is_active_location_manager($1::uuid, $3::uuid) AS other`,
          [orgA.orgId, locA.id, locAOther.id],
        );
        expect(res.rows[0]).toEqual({ a: true, other: false });
      },
    );
    await withTenantCtx(
      { v: 1, org: orgA.orgId, actor: 'user', user: orgA.mgrQ7, role: 'member', le_scope: [leA], flags: [] },
      async (c) => {
        const res = await c.query<{ a: boolean; other: boolean }>(
          `SELECT ludy_hr.is_active_location_manager($1::uuid, $2::uuid) AS a,
                  ludy_hr.is_active_location_manager($1::uuid, $3::uuid) AS other`,
          [orgA.orgId, locA.id, locAOther.id],
        );
        expect(res.rows[0]).toEqual({ a: false, other: false });
      },
    );

    // 1c. DELETE is denied (no DELETE privilege + restrictive USING (false)), and write guard blocks cross-entity location FK
    await withTenantCtx(
      { v: 1, org: orgA.orgId, actor: 'user', user: orgA.owner, role: 'owner', le_scope: ['*'], flags: [] },
      async (c) => {
        await expectSqlRejects(
          c,
          `DELETE FROM ludy_hr.work_location WHERE org_id = $1 AND id = $2`,
          [orgA.orgId, locA.id],
          '42501',
          'work_location DELETE denied',
        );
        await expectSqlRejects(
          c,
          `DELETE FROM ludy_hr.shift_staffing_target WHERE org_id = $1 AND id = $2`,
          [orgA.orgId, targetA.id],
          '42501',
          'shift_staffing_target DELETE denied',
        );
        await expectSqlRejects(
          c,
          `INSERT INTO ludy_hr.shift_staffing_target
             (org_id, legal_entity_id, work_location_id, shift_template_id, min_headcount, target_headcount, created_by)
           VALUES ($1, $2, $3, $4, 1, 2, $5)`,
          [orgA.orgId, leA, locAOther.id, tplA.id, orgA.owner],
          '23514',
          'cross-entity shift_staffing_target FK rejected',
        );
      },
    );

    // 2a. Catalog verification: restrictive mcp_sealed_closed and member_vy_sealed_closed policies exist on both tables
    for (const tableName of ['work_location', 'shift_staffing_target']) {
      const policies = await adminPool.query<{
        polname: string;
        polcmd: string;
        polpermissive: boolean;
      }>(
        `SELECT pol.polname, pol.polcmd::text AS polcmd, pol.polpermissive
           FROM pg_catalog.pg_policy pol
           JOIN pg_catalog.pg_class cls ON cls.oid = pol.polrelid
           JOIN pg_catalog.pg_namespace ns ON ns.oid = cls.relnamespace
          WHERE ns.nspname = $1
            AND cls.relname = $2
            AND pol.polname IN ('mcp_sealed_closed', 'member_vy_sealed_closed')
          ORDER BY pol.polname`,
        [dbIds.schema('hr'), tableName],
      );
      expect(policies.rows, tableName).toEqual([
        { polname: 'mcp_sealed_closed', polcmd: '*', polpermissive: false },
        { polname: 'member_vy_sealed_closed', polcmd: '*', polpermissive: false },
      ]);
    }

    // 2b. Runtime verification: mcp_* and member_vy sealed contexts see 0 rows and fail closed on INSERT/UPDATE
    for (const sealedKind of ['mcp_company', 'mcp_tool', 'mcp_engage_write', 'member_vy'] as const) {
      await withTenantCtx(
        {
          v: 1,
          org: orgA.orgId,
          actor: 'user',
          user: orgA.owner,
          role: 'owner',
          kind: sealedKind,
          le_scope: ['*'],
          flags: [],
        },
        async (c) => {
          const locs = await c.query(`SELECT id FROM ludy_hr.work_location WHERE org_id = $1`, [orgA.orgId]);
          expect(locs.rows, `${sealedKind} work_location SELECT`).toEqual([]);
          const tgts = await c.query(`SELECT id FROM ludy_hr.shift_staffing_target WHERE org_id = $1`, [orgA.orgId]);
          expect(tgts.rows, `${sealedKind} shift_staffing_target SELECT`).toEqual([]);

          const updLoc = await c.query(
            `UPDATE ludy_hr.work_location SET name = 'Sealed Write' WHERE org_id = $1 AND id = $2`,
            [orgA.orgId, locA.id],
          );
          expect(updLoc.rowCount, `${sealedKind} work_location UPDATE`).toBe(0);
          const updTgt = await c.query(
            `UPDATE ludy_hr.shift_staffing_target SET min_headcount = 5 WHERE org_id = $1 AND id = $2`,
            [orgA.orgId, targetA.id],
          );
          expect(updTgt.rowCount, `${sealedKind} shift_staffing_target UPDATE`).toBe(0);

          await expectSqlRejects(
            c,
            `INSERT INTO ludy_hr.work_location (org_id, legal_entity_id, code, name, created_by)
             VALUES ($1, $2, 'SEAL-1', 'Sealed Forged', $3)`,
            [orgA.orgId, leA, orgA.owner],
            '42501',
            `${sealedKind} work_location INSERT`,
          );

          await expectSqlRejects(
            c,
            `INSERT INTO ludy_hr.shift_staffing_target
               (org_id, legal_entity_id, work_location_id, shift_template_id, min_headcount, target_headcount, created_by)
             VALUES ($1, $2, $3, $4, 1, 2, $5)`,
            [orgA.orgId, leA, locA.id, tplA.id, orgA.owner],
            '42501',
            `${sealedKind} shift_staffing_target INSERT`,
          );
        },
      );
    }

    // 2c. SECURITY DEFINER pg_proc hardening & fail-closed matrix for is_active_location_manager
    const fnSig = `${dbIds.schema('hr')}.is_active_location_manager(uuid,uuid)`;
    const fnMeta = (
      await adminPool.query<{
        prosecdef: boolean;
        proconfig: string[] | null;
        pub_exec: boolean;
        auth_reader_exec: boolean;
        prober_exec: boolean;
        reporter_exec: boolean;
        tenant_exec: boolean;
      }>(
        `SELECT p.prosecdef,
                p.proconfig,
                pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS pub_exec,
                pg_catalog.has_function_privilege($2, p.oid, 'EXECUTE') AS auth_reader_exec,
                pg_catalog.has_function_privilege($3, p.oid, 'EXECUTE') AS prober_exec,
                pg_catalog.has_function_privilege($4, p.oid, 'EXECUTE') AS reporter_exec,
                pg_catalog.has_function_privilege($5, p.oid, 'EXECUTE') AS tenant_exec
           FROM pg_catalog.pg_proc p
          WHERE p.oid = $1::pg_catalog.regprocedure`,
        [
          fnSig,
          dbIds.role('auth_reader'),
          dbIds.role('prober'),
          dbIds.role('reporter'),
          dbIds.role('tenant'),
        ],
      )
    ).rows[0];
    expect(fnMeta).toEqual({
      prosecdef: true,
      proconfig: ['search_path=pg_catalog, pg_temp'],
      pub_exec: false,
      auth_reader_exec: false,
      prober_exec: false,
      reporter_exec: false,
      tenant_exec: true,
    });

    // System actor, non-member, wrong le_scope, archived location, and viewer-demoted manager fail closed on is_active_location_manager
    await withTenantCtx(
      { v: 1, org: orgA.orgId, actor: 'system', user: null, role: null, le_scope: ['*'], flags: [] },
      async (c) => {
        const res = await c.query<{ ok: boolean }>(
          `SELECT ludy_hr.is_active_location_manager($1::uuid, $2::uuid) AS ok`,
          [orgA.orgId, locA.id],
        );
        expect(res.rows[0]?.ok).toBe(false);
      },
    );
    await withTenantCtx(
      { v: 1, org: orgA.orgId, actor: 'user', user: orgA.viewer, role: 'viewer', le_scope: ['*'], flags: [] },
      async (c) => {
        const res = await c.query<{ ok: boolean }>(
          `SELECT ludy_hr.is_active_location_manager($1::uuid, $2::uuid) AS ok`,
          [orgA.orgId, locA.id],
        );
        expect(res.rows[0]?.ok).toBe(false);
      },
    );
    await withTenantCtx(
      { v: 1, org: orgA.orgId, actor: 'user', user: orgB.mgrQ1, role: 'member', le_scope: ['*'], flags: [] },
      async (c) => {
        // Non-member from orgB fails closed even with orgA context
        const res = await c.query<{ ok: boolean }>(
          `SELECT ludy_hr.is_active_location_manager($1::uuid, $2::uuid) AS ok`,
          [orgA.orgId, locA.id],
        );
        expect(res.rows[0]?.ok).toBe(false);
      },
    );
    await withTenantCtx(
      { v: 1, org: orgA.orgId, actor: 'user', user: orgA.mgrQ1, role: 'member', le_scope: [leAOther], flags: [] },
      async (c) => {
        // mgrQ1 manages locA in leA, so under le_scope=[leAOther] helper MUST return false
        const res = await c.query<{ ok: boolean }>(
          `SELECT ludy_hr.is_active_location_manager($1::uuid, $2::uuid) AS ok`,
          [orgA.orgId, locA.id],
        );
        expect(res.rows[0]?.ok).toBe(false);
      },
    );
    const archivedLoc = await orgA.exec<HrWorkLocationView>(orgA.owner, 'hr.workLocation.create', {
      legalEntityId: leA,
      code: 'CN-ARCH',
      name: 'Chi nhanh Tam Ngung',
      managerUserId: orgA.mgrQ1,
    });
    await orgA.exec(orgA.owner, 'hr.workLocation.archive', { locationId: archivedLoc.id });
    await withTenantCtx(
      { v: 1, org: orgA.orgId, actor: 'user', user: orgA.mgrQ1, role: 'member', le_scope: ['*'], flags: [] },
      async (c) => {
        const res = await c.query<{ ok: boolean }>(
          `SELECT ludy_hr.is_active_location_manager($1::uuid, $2::uuid) AS ok`,
          [orgA.orgId, archivedLoc.id],
        );
        expect(res.rows[0]?.ok).toBe(false);
      },
    );

    // Demoting an assigned branch manager to viewer in tenant_member immediately revokes is_active_location_manager
    await adminPool.query(
      `UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2`,
      [orgA.orgId, orgA.mgrQ1],
    );
    await withTenantCtx(
      { v: 1, org: orgA.orgId, actor: 'user', user: orgA.mgrQ1, role: 'viewer', le_scope: ['*'], flags: [] },
      async (c) => {
        const res = await c.query<{ ok: boolean }>(
          `SELECT ludy_hr.is_active_location_manager($1::uuid, $2::uuid) AS ok`,
          [orgA.orgId, locA.id],
        );
        expect(res.rows[0]?.ok).toBe(false);
      },
    );
  }, 180_000);

  it('enforces Branch Manager RBAC, unmanaged departmentId 403s, and zero salary/VND leakage via RPC & direct SQL', async () => {
    const o = await setupOrg('rbac');

    const seeded = await o.exec<HrShiftTemplateSeedResult>(o.admin, 'hr.shift.template.seed_defaults', {});
    const morningTpl = seeded.templates.find((t) => t.code === 'CA_SANG')!;
    const afternoonTpl = seeded.templates.find((t) => t.code === 'CA_CHIEU')!;

    // Create two departments (neither managed by mgrQ1) and two branches (mgrQ1 -> Q1, mgrQ7 -> Q7)
    const { departmentId: deptSales } = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Ban hang',
      payFunction: 'sales',
    });
    const { departmentId: deptKitchen } = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Bep',
      payFunction: 'admin',
    });

    const locQ1 = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
      code: 'CN-Q1',
      name: 'Chi nhanh Quan 1',
      address: '100 Le Loi, Q1',
      managerUserId: o.mgrQ1,
    });
    const locQ7 = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
      code: 'CN-Q7',
      name: 'Chi nhanh Quan 7',
      address: '200 Nguyen Van Linh, Q7',
      managerUserId: o.mgrQ7,
    });

    const addEmp = async (
      displayName: string,
      userId: string,
      wage: string,
      homeLocationId: string,
      departmentId: string,
      allowCrossBranchShifts: boolean,
    ) => {
      const { employeeId } = await o.exec<HrWritten>(
        o.owner,
        'hr.payroll.employee.add',
        {
          displayName,
          departmentId,
          homeLocationId,
          allowCrossBranchShifts,
          employment: {
            effectiveFrom: '2026-01-01',
            contractType: 'indefinite',
            region: 'I',
            baseWage: wage,
          },
        },
        asMfa(o.owner),
      );
      await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId, userId }, asMfa(o.owner));
      return employeeId as string;
    };

    const empQ1 = await addEmp(CANARY_NAME_Q1, o.staffQ1, CANARY_WAGE_Q1, locQ1.id, deptSales, false);
    const empQ7 = await addEmp(CANARY_NAME_NON_FLOATER, o.nonFloater, CANARY_WAGE_Q7, locQ7.id, deptKitchen, false);
    const empFloater = await addEmp(CANARY_NAME_FLOATER_A, o.floaterA, CANARY_WAGE_Q7, locQ7.id, deptSales, true);

    const monDate = '2027-07-05';

    // Branch manager mgrQ1 CAN manage staffing target, shift assignment, and open slot for own branch Q1
    const q1Target = await o.exec<HrShiftStaffingTargetView>(o.mgrQ1, 'hr.shift.staffingTarget.upsert', {
      workLocationId: locQ1.id,
      shiftTemplateId: morningTpl.id,
      dayOfWeek: 1,
      minHeadcount: 2,
      targetHeadcount: 3,
    });
    expect(q1Target.workLocationId).toBe(locQ1.id);

    const q1Assign = await o.exec<HrShiftAssignmentView>(o.mgrQ1, 'hr.shift.assignment.upsert', {
      employeeId: empQ1,
      workLocationId: locQ1.id,
      shiftTemplateId: morningTpl.id,
      workDate: monDate,
      publishStatus: 'published',
    });
    expect(q1Assign.workLocationId).toBe(locQ1.id);

    const q1OpenSlot = await o.exec<HrShiftOpenSlotView>(o.mgrQ1, 'hr.shift.open_slot.create', {
      shiftTemplateId: afternoonTpl.id,
      workLocationId: locQ1.id,
      workDate: monDate,
      slotsNeeded: 1,
      crossBranchAllowed: true,
    });
    expect(q1OpenSlot.workLocationId).toBe(locQ1.id);

    // Floater claims Q1 open slot; mgrQ7 cannot approve Q1's claim (RLS hides -> 404), mgrQ1 approves cleanly
    const floaterClaim = await o.exec<HrSelfShiftOpenClaimResult>(o.floaterA, 'hr.self.shift.open_claim.submit', {
      openSlotId: q1OpenSlot.id,
    });
    await expect(
      o.exec(o.mgrQ7, 'hr.shift.open_claim.approve', { claimId: floaterClaim.id }),
    ).rejects.toMatchObject({ status: 404 });
    const approved = await o.exec<HrShiftOpenClaimDecisionResult>(o.mgrQ1, 'hr.shift.open_claim.approve', {
      claimId: floaterClaim.id,
    });
    expect(approved.claim.status).toBe('approved');
    expect(approved.slot.status).toBe('filled');

    // Seed Q7 assignment & target by admin
    await o.exec(o.admin, 'hr.shift.staffingTarget.upsert', {
      workLocationId: locQ7.id,
      shiftTemplateId: morningTpl.id,
      dayOfWeek: 1,
      minHeadcount: 1,
      targetHeadcount: 2,
    });
    await o.exec(o.admin, 'hr.shift.assignment.upsert', {
      employeeId: empQ7,
      workLocationId: locQ7.id,
      shiftTemplateId: morningTpl.id,
      workDate: monDate,
      publishStatus: 'published',
    });

    // Cross-branch mutations by mgrQ1 targeting Q7 (or null org-wide target) MUST fail closed with 403
    await expect(
      o.exec(o.mgrQ1, 'hr.shift.staffingTarget.upsert', {
        workLocationId: locQ7.id,
        shiftTemplateId: morningTpl.id,
        dayOfWeek: 2,
        minHeadcount: 1,
        targetHeadcount: 2,
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.mgrQ1, 'hr.shift.staffingTarget.upsert', {
        workLocationId: null,
        shiftTemplateId: morningTpl.id,
        dayOfWeek: 2,
        minHeadcount: 1,
        targetHeadcount: 2,
      }),
    ).rejects.toMatchObject({ status: 403 });
    // Cross-branch assignment targeting hidden non-floater empQ7 fails closed via lock_shift_employee_active (404),
    // while targeting visible own-branch employee empQ1 at another branch locQ7 fails closed via scope guard (403).
    await expect(
      o.exec(o.mgrQ1, 'hr.shift.assignment.upsert', {
        employeeId: empQ7,
        workLocationId: locQ7.id,
        shiftTemplateId: afternoonTpl.id,
        workDate: '2027-07-06',
        publishStatus: 'draft',
      }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      o.exec(o.mgrQ1, 'hr.shift.assignment.upsert', {
        employeeId: empQ1,
        workLocationId: locQ7.id,
        shiftTemplateId: afternoonTpl.id,
        workDate: '2027-07-06',
        publishStatus: 'draft',
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.mgrQ1, 'hr.shift.open_slot.create', {
        shiftTemplateId: afternoonTpl.id,
        workLocationId: locQ7.id,
        workDate: '2027-07-06',
        slotsNeeded: 1,
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.query(o.mgrQ1, 'hr.shift.coverage.branchGaps', {
        workLocationId: locQ7.id,
        dateFrom: monDate,
        dateTo: monDate,
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.query(o.mgrQ1, 'hr.branch.summary.get', {
        workLocationId: locQ7.id,
        dateFrom: monDate,
        dateTo: monDate,
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Unmanaged departmentId requests by branch manager mgrQ1 MUST fail closed with 403
    await expect(
      o.query(o.mgrQ1, 'hr.shift.roster.get', {
        weekStart: monDate,
        departmentId: deptKitchen,
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.mgrQ1, 'hr.shift.open_slot.create', {
        shiftTemplateId: afternoonTpl.id,
        workLocationId: locQ1.id,
        departmentId: deptKitchen,
        workDate: '2027-07-07',
        slotsNeeded: 1,
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.query(o.mgrQ1, 'hr.shift.open_slot.list', {
        weekStart: monDate,
        departmentId: deptKitchen,
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.query(o.mgrQ1, 'hr.shift.open_claim.list', {
        weekStart: monDate,
        departmentId: deptKitchen,
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.query(o.mgrQ1, 'hr.shift.coverage.branchGaps', {
        dateFrom: monDate,
        dateTo: monDate,
        departmentId: deptKitchen,
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Record worked hours on monDate so owner summary computes exact decimal-string VND labor cost
    const logQ1 = await o.exec<HrAttendanceLogView>(o.staffQ1, 'hr.self.attendance.check_in', {
      method: 'web',
      note: 'Check-in Q1',
    });
    const tagClient = await adminPool.connect();
    let tagBroken = false;
    try {
      await tagClient.query('BEGIN');
      await tagClient.query(
        `SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', $1::uuid, 'actor', 'user', 'user', $2::uuid, 'role', 'owner',
          'le_scope', '["*"]'::jsonb, 'flags', '[]'::jsonb
        ))`,
        [o.orgId, o.owner],
      );
      await tagClient.query(
        `UPDATE ludy_hr.attendance_log
            SET work_date = $2::date,
                work_location_id = $3::uuid,
                worked_minutes = 480,
                checked_in_at = '2027-07-05T06:00:00+07:00'::timestamptz,
                checked_out_at = '2027-07-05T14:00:00+07:00'::timestamptz,
                status = 'present'
          WHERE org_id = $1 AND id = $4`,
        [o.orgId, monDate, locQ1.id, logQ1.id],
      );
      await tagClient.query('COMMIT');
    } catch (err) {
      await tagClient.query('ROLLBACK').catch(() => {
        tagBroken = true;
      });
      throw err;
    } finally {
      tagClient.release(tagBroken);
    }

    // Branch manager hr.branch.summary.get returns ONLY locQ1 and ZERO salary / base_wage / hourly_rate / VND labor cost fields
    const mgrSummary = await o.query<HrBranchSummaryResult>(o.mgrQ1, 'hr.branch.summary.get', {
      dateFrom: monDate,
      dateTo: monDate,
    });
    expect(mgrSummary.includesLaborCost).toBe(false);
    expect(mgrSummary.branches).toHaveLength(1);
    expect(mgrSummary.branches[0]!.workLocationId).toBe(locQ1.id);
    expect('laborCost' in mgrSummary.branches[0]!).toBe(false);
    expect('laborCost' in mgrSummary.totals).toBe(false);
    assertZeroSalaryFields('branch manager hr.branch.summary.get', mgrSummary);

    // Regular staff and viewer get 403 on hr.branch.summary.get
    await expect(
      o.query(o.staffQ1, 'hr.branch.summary.get', { dateFrom: monDate, dateTo: monDate }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.query(o.viewer, 'hr.branch.summary.get', { dateFrom: monDate, dateTo: monDate }),
    ).rejects.toMatchObject({ status: 403 });

    // Owner and admin receive decimal-string VND labor cost (Q1: 8h * 100,000 + 8h * 75,000 = 1,400,000 VND)
    for (const privUser of [o.owner, o.admin]) {
      const privSummary = await o.query<HrBranchSummaryResult>(privUser, 'hr.branch.summary.get', {
        dateFrom: monDate,
        dateTo: monDate,
      });
      expect(privSummary.includesLaborCost).toBe(true);
      const sumQ1 = privSummary.branches.find((b) => b.workLocationId === locQ1.id)!;
      expect(sumQ1.laborCost).toBeTruthy();
      expect(sumQ1.laborCost!.estimatedNormalCostVnd).toBe('1400000');
      expect(sumQ1.laborCost!.estimatedOvertimeCostVnd).toBe('0');
      expect(sumQ1.laborCost!.estimatedTotalLaborCostVnd).toBe('1400000');
      expect(sumQ1.laborCost!.overtimeMultiplierRules.every((r) => r.status === 'commentary')).toBe(true);
    }

    // Direct tenant DB queries as branch manager mgrQ1 and regular staff staffQ1 MUST return ZERO rows
    // from salary/wage tables (payroll_employment, payroll_line) and zero other-branch staffing targets.
    for (const userId of [o.mgrQ1, o.staffQ1]) {
      await withTenantCtx(
        { v: 1, org: o.orgId, actor: 'user', user: userId, role: 'member', le_scope: ['*'], flags: [] },
        async (c) => {
          const empWages = await c.query(
            `SELECT id, base_wage FROM ludy_hr.payroll_employment WHERE org_id = $1`,
            [o.orgId],
          );
          expect(empWages.rows, `payroll_employment for ${userId}`).toEqual([]);
          const payLines = await c.query(
            `SELECT id, gross, net FROM ludy_hr.payroll_line WHERE org_id = $1`,
            [o.orgId],
          );
          expect(payLines.rows, `payroll_line for ${userId}`).toEqual([]);
        },
      );
    }

    // Also verify branch manager list of staffing targets only sees own branch Q1
    const mgrTargets = await o.query<HrShiftStaffingTargetListResult>(o.mgrQ1, 'hr.shift.staffingTarget.list', {});
    expect(mgrTargets.targets.map((t) => t.id)).toEqual([q1Target.id]);

    // DB trigger shift_assignment_insert_guard: even when a non-admin branch manager manages a second branch (locExtra),
    // assigning a non-floater employee (empQ1, allowCrossBranchShifts=false) away from home_location_id (locQ1) fails closed
    // with 403 HR_SHIFT_CROSS_BRANCH_DISALLOWED.
    const locExtra = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
      code: 'CN-Q3',
      name: 'Chi nhanh Quan 3',
      address: '789 Vo Van Tan, Q3',
      managerUserId: o.mgrQ1,
    });
    await expect(
      o.exec(o.mgrQ1, 'hr.shift.assignment.upsert', {
        employeeId: empQ1,
        workLocationId: locExtra.id,
        shiftTemplateId: afternoonTpl.id,
        workDate: '2027-07-06',
        publishStatus: 'draft',
      }),
    ).rejects.toMatchObject({ code: 'HR_SHIFT_CROSS_BRANCH_DISALLOWED', status: 403 });

    // Ensure unused variable lint check is satisfied by confirming empFloater was assigned at Q1 via claim approval
    expect(empFloater).toBeTruthy();
  }, 180_000);

  it('enforces Vietnam Labor Code Art. 107 deterministic OT caps with decimal.js precision (daily 12h, monthly 40h, annual 200h/300h)', async () => {
    // 4a. Pure decimal.js boundary precision (zero float drift)
    const exactDaily = evaluateLaborCodeArt107Caps({
      normalShiftHoursToday: '7.70',
      existingDailyOtHours: '0.10',
      additionalOtHours: '4.20',
      existingMonthlyOtHours: '0',
      existingAnnualOtHours: '0',
      annualCapHours: 200,
    });
    expect(exactDaily.dailyCombinedHours).toBe('12.00');
    expect(exactDaily.exceedsDailyCombinedCap).toBe(false);
    expect(exactDaily.warnings).toEqual([]);

    const overDaily = evaluateLaborCodeArt107Caps({
      normalShiftHoursToday: '7.70',
      existingDailyOtHours: '0.10',
      additionalOtHours: '4.21',
      existingMonthlyOtHours: '0',
      existingAnnualOtHours: '0',
      annualCapHours: 200,
    });
    expect(overDaily.dailyCombinedHours).toBe('12.01');
    expect(overDaily.exceedsDailyCombinedCap).toBe(true);
    expect(overDaily.hasCritical).toBe(true);
    expect(overDaily.warnings).toEqual([
      expect.objectContaining({
        code: 'daily_combined_12h_exceeded',
        severity: 'critical',
        actualHours: '12.01',
        limitHours: '12.00',
      }),
    ]);

    const belowMonthlyNear = evaluateLaborCodeArt107Caps({
      existingMonthlyOtHours: '30.99',
      additionalOtHours: '1.00',
      existingAnnualOtHours: '30.99',
      annualCapHours: 200,
    });
    expect(belowMonthlyNear.monthlyOtHours).toBe('31.99');
    expect(belowMonthlyNear.nearMonthlyCap).toBe(false);
    expect(belowMonthlyNear.exceedsMonthlyCap).toBe(false);

    const exactMonthlyNear = evaluateLaborCodeArt107Caps({
      existingMonthlyOtHours: '31.50',
      additionalOtHours: '0.50',
      existingAnnualOtHours: '31.50',
      annualCapHours: 200,
    });
    expect(exactMonthlyNear.monthlyOtHours).toBe('32.00');
    expect(exactMonthlyNear.monthlyRemainingHours).toBe('8.00');
    expect(exactMonthlyNear.monthlyPercentOfCap).toBe(80);
    expect(exactMonthlyNear.nearMonthlyCap).toBe(true);
    expect(exactMonthlyNear.exceedsMonthlyCap).toBe(false);
    expect(exactMonthlyNear.warnings).toEqual([
      expect.objectContaining({ code: 'monthly_ot_near_cap', severity: 'warn', actualHours: '32.00', limitHours: '40.00' }),
    ]);

    const overMonthly = evaluateLaborCodeArt107Caps({
      existingMonthlyOtHours: '39.75',
      additionalOtHours: '0.26',
      existingAnnualOtHours: '39.75',
      annualCapHours: 200,
    });
    expect(overMonthly.monthlyOtHours).toBe('40.01');
    expect(overMonthly.monthlyRemainingHours).toBe('0.00');
    expect(overMonthly.exceedsMonthlyCap).toBe(true);
    expect(overMonthly.warnings).toEqual([
      expect.objectContaining({ code: 'monthly_ot_exceeded', severity: 'critical', actualHours: '40.01', limitHours: '40.00' }),
    ]);

    // Annual 200h default vs 300h special-sector opt-in
    const nearAnnual200 = evaluateLaborCodeArt107Caps({
      existingMonthlyOtHours: '4',
      additionalOtHours: '2',
      existingAnnualOtHours: '158',
      annualCapHours: 200,
    });
    expect(nearAnnual200.annualOtHours).toBe('160.00');
    expect(nearAnnual200.annualRemainingHours).toBe('40.00');
    expect(nearAnnual200.nearAnnualCap).toBe(true);
    expect(nearAnnual200.exceedsAnnualCap).toBe(false);
    expect(nearAnnual200.warnings).toEqual([
      expect.objectContaining({ code: 'annual_ot_near_cap', severity: 'warn', actualHours: '160.00', limitHours: '200.00' }),
    ]);

    const overAnnual200 = evaluateLaborCodeArt107Caps({
      existingMonthlyOtHours: '4',
      additionalOtHours: '0.01',
      existingAnnualOtHours: '200.00',
      annualCapHours: 200,
    });
    expect(overAnnual200.annualOtHours).toBe('200.01');
    expect(overAnnual200.exceedsAnnualCap).toBe(true);
    expect(overAnnual200.warnings).toEqual([
      expect.objectContaining({ code: 'annual_ot_exceeded', severity: 'critical', actualHours: '200.01', limitHours: '200.00' }),
    ]);

    const underAnnual300 = evaluateLaborCodeArt107Caps({
      existingMonthlyOtHours: '4',
      additionalOtHours: '0.01',
      existingAnnualOtHours: '200.00',
      annualCapHours: 300,
    });
    expect(underAnnual300.nearAnnualCap).toBe(false);
    expect(underAnnual300.exceedsAnnualCap).toBe(false);
    expect(underAnnual300.annualRemainingHours).toBe('99.99');

    const overAnnual300 = evaluateLaborCodeArt107Caps({
      existingMonthlyOtHours: '4',
      additionalOtHours: '0.01',
      existingAnnualOtHours: '300.00',
      annualCapHours: 300,
    });
    expect(overAnnual300.exceedsAnnualCap).toBe(true);
    expect(overAnnual300.warnings).toEqual([
      expect.objectContaining({ code: 'annual_ot_exceeded', severity: 'critical', actualHours: '300.01', limitHours: '300.00' }),
    ]);

    // 4b. End-to-end PG17 verification across OT preview/submit/approve and tenant 200h -> 300h cap setting
    const o = await setupOrg('ot107');
    const seeded = await o.exec<HrShiftTemplateSeedResult>(o.admin, 'hr.shift.template.seed_defaults', {});
    const morningTpl = seeded.templates.find((t) => t.code === 'CA_SANG')!;

    const { employeeId } = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: CANARY_NAME_Q1,
        employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: CANARY_WAGE_Q1 },
      },
      asMfa(o.owner),
    );
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId, userId: o.staffQ1 }, asMfa(o.owner));

    // Assign 8h shift on 2027-08-02
    await o.exec<HrShiftAssignmentView>(o.admin, 'hr.shift.assignment.upsert', {
      employeeId,
      shiftTemplateId: morningTpl.id,
      workDate: '2027-08-02',
      publishStatus: 'published',
    });

    // Seed 164h of historical approved OT in earlier 2027 months (Jan-May) so YTD starts near 200h cap.
    // Every row respects overtime_request CHECK (hours > 0 AND hours <= 24): Jan-Apr = 2 x 18h (36h/mo), May = 20h -> 164h.
    const priorSeedRows: ReadonlyArray<{ ym: string; day: string; hours: string }> = [
      { ym: '2027-01', day: '11', hours: '18' },
      { ym: '2027-01', day: '12', hours: '18' },
      { ym: '2027-02', day: '08', hours: '18' },
      { ym: '2027-02', day: '09', hours: '18' },
      { ym: '2027-03', day: '08', hours: '18' },
      { ym: '2027-03', day: '09', hours: '18' },
      { ym: '2027-04', day: '12', hours: '18' },
      { ym: '2027-04', day: '13', hours: '18' },
      { ym: '2027-05', day: '10', hours: '20' },
    ];
    for (const row of priorSeedRows) {
      await adminPool.query(
        `INSERT INTO ludy_hr.overtime_request
           (org_id, legal_entity_id, employee_id, month, work_date, hours, day_type, is_night, status, created_by)
         VALUES ($1, $2, $3, $4, $5::date, $6::numeric, 'weekday', false, 'approved', $7)`,
        [o.orgId, o.leDefault, employeeId, row.ym, `${row.ym}-${row.day}`, row.hours, o.staffQ1],
      );
    }

    // Seed 36h approved OT in 2027-08 across 9 actual weekdays (skipping Sat 08-07 & Sun 08-08) -> month=36h, year=200h
    for (const day of ['03', '04', '05', '06', '09', '10', '11', '12', '13']) {
      const sub = await o.exec<HrSelfOvertimeSubmitResult>(o.staffQ1, 'hr.self.overtime.submit', {
        workDate: `2027-08-${day}`,
        hours: '4',
        dayType: 'weekday',
        reason: 'Peak shift coverage',
      });
      await o.exec<HrOvertimeActionResult>(o.admin, 'hr.overtime.approve_final', { requestId: sub.requestId });
    }

    // Previewing 5h on 2027-08-02 (already has 8h shift -> 13h daily, 41h monthly, 205h annual) triggers ALL 3 critical warnings!
    const preview200 = await o.query<HrSelfOvertimePreviewResult>(o.staffQ1, 'hr.self.overtime.preview', {
      workDate: '2027-08-02',
      hours: '5',
    });
    const codes200 = (preview200.otCapWarnings ?? []).map((w) => w.code);
    expect(codes200).toContain('daily_combined_12h_exceeded');
    expect(codes200).toContain('monthly_ot_exceeded');
    expect(codes200).toContain('annual_ot_exceeded');

    // Switch org annual cap to 300h special-sector opt-in -> annual_ot_exceeded clears while daily + monthly critical remain
    await o.exec(o.owner, 'hr.overtime.settings.set', { annualCapHours: 300 });
    const preview300 = await o.query<HrSelfOvertimePreviewResult>(o.staffQ1, 'hr.self.overtime.preview', {
      workDate: '2027-08-02',
      hours: '5',
    });
    const codes300 = (preview300.otCapWarnings ?? []).map((w) => w.code);
    expect(codes300).toContain('daily_combined_12h_exceeded');
    expect(codes300).toContain('monthly_ot_exceeded');
    expect(codes300).not.toContain('annual_ot_exceeded');
    expect(codes300).not.toContain('annual_ot_near_cap');
  }, 180_000);

  it('enforces cross-branch open-slot eligibility, advisory-locked concurrent claim capacity, Art. 109 rest guard, PDPL ludy_messenger payloads, and Ly AI-off parity', async () => {
    const o = await setupOrg('ops');

    const seeded = await o.exec<HrShiftTemplateSeedResult>(o.admin, 'hr.shift.template.seed_defaults', {});
    const morningTpl = seeded.templates.find((t) => t.code === 'CA_SANG')!;
    const afternoonTpl = seeded.templates.find((t) => t.code === 'CA_CHIEU')!;
    const nightTpl = seeded.templates.find((t) => t.code === 'CA_DEM')!;

    const locQ1 = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
      code: 'CN-Q1',
      name: 'Chi nhanh Quan 1',
      address: '123 Le Loi, Q1',
      managerUserId: o.mgrQ1,
    });
    const locQ7 = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
      code: 'CN-Q7',
      name: 'Chi nhanh Quan 7',
      address: '456 Nguyen Van Linh, Q7',
      managerUserId: o.mgrQ7,
    });

    const addEmp = async (
      displayName: string,
      userId: string,
      wage: string,
      homeLocationId: string,
      allowCrossBranchShifts: boolean,
    ) => {
      const { employeeId } = await o.exec<HrWritten>(
        o.owner,
        'hr.payroll.employee.add',
        {
          displayName,
          homeLocationId,
          allowCrossBranchShifts,
          employment: {
            effectiveFrom: '2026-01-01',
            contractType: 'indefinite',
            region: 'I',
            baseWage: wage,
          },
        },
        asMfa(o.owner),
      );
      await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId, userId }, asMfa(o.owner));
      return employeeId as string;
    };

    const empQ1 = await addEmp(CANARY_NAME_Q1, o.staffQ1, CANARY_WAGE_Q1, locQ1.id, false);
    const empFloaterA = await addEmp(CANARY_NAME_FLOATER_A, o.floaterA, CANARY_WAGE_Q7, locQ7.id, true);
    const empFloaterB = await addEmp(CANARY_NAME_FLOATER_B, o.floaterB, CANARY_WAGE_Q7, locQ7.id, true);
    await addEmp(CANARY_NAME_NON_FLOATER, o.nonFloater, CANARY_WAGE_Q7, locQ7.id, false);

    // Wire a real ludy_messenger HR alert channel to prove PDPL content-free delivery end-to-end
    const messengerCh = await o.exec<MessengerChannelView>(o.owner, 'messenger.channel.create', {
      kind: 'public',
      name: 'hr-shifts-alerts',
      slug: `hr-shifts-alerts-${randomUUID().slice(0, 6)}`,
    });
    const chatDeps: HrChatDeps = {
      runtime: rt,
      broker: null,
      publicUrl: 'https://app.ludy.vn',
      saves: new HrChatSaveBudget(100),
      tests: new HrChatTestBudget(100),
    };
    const savedChatCh = await saveHrChatChannel(
      chatDeps,
      { orgId: o.orgId, orgSlug: o.slug, actor: asUser(o.owner), role: 'owner' },
      { kind: 'ludy_messenger', label: 'HR Shifts Messenger', messengerChannelId: messengerCh.id },
    );
    expect(savedChatCh.kind).toBe('ludy_messenger');

    const monDate = '2027-09-06'; // Monday (DOW 1)
    const tueDate = '2027-09-07';
    const wedDate = '2027-09-08';

    // Set understaffed target at Q1 Monday morning (min=2, target=3) and assign empQ1
    await o.exec(o.admin, 'hr.shift.staffingTarget.upsert', {
      workLocationId: locQ1.id,
      shiftTemplateId: morningTpl.id,
      dayOfWeek: 1,
      minHeadcount: 2,
      targetHeadcount: 3,
    });
    await o.exec<HrShiftAssignmentView>(o.admin, 'hr.shift.assignment.upsert', {
      employeeId: empQ1,
      workLocationId: locQ1.id,
      shiftTemplateId: morningTpl.id,
      workDate: monDate,
      publishStatus: 'published',
    });

    // 5a. Cross-branch eligibility: crossBranchAllowed=false rejects cross-branch floater; allowCrossBranchShifts=false rejects nonFloater
    const localOnlySlot = await o.exec<HrShiftOpenSlotView>(o.admin, 'hr.shift.open_slot.create', {
      shiftTemplateId: afternoonTpl.id,
      workLocationId: locQ1.id,
      workDate: tueDate,
      slotsNeeded: 1,
      crossBranchAllowed: false,
    });
    const floaterListTue = await o.query<HrSelfShiftOpenSlotListResult>(o.floaterA, 'hr.self.shift.open_slot.list', {
      weekStart: monDate,
    });
    expect(floaterListTue.slots.find((s) => s.id === localOnlySlot.id)).toMatchObject({
      eligible: false,
      ineligibleReason: 'cross_branch_disallowed',
    });
    await expect(
      o.exec(o.floaterA, 'hr.self.shift.open_claim.submit', { openSlotId: localOnlySlot.id }),
    ).rejects.toMatchObject({ status: 409 });

    // Open cross-branch slot on Monday afternoon with broadcastToFloaters: true -> enqueues PDPL content-free ludy_messenger delivery
    const raceSlot = await o.exec<HrShiftOpenSlotView>(o.admin, 'hr.shift.open_slot.create', {
      shiftTemplateId: afternoonTpl.id,
      workLocationId: locQ1.id,
      workDate: monDate,
      slotsNeeded: 1,
      crossBranchAllowed: true,
      broadcastToFloaters: true,
      note: 'Ho tro ca chieu chi nhanh Q1',
    });

    // Non-floater (allowCrossBranchShifts=false) is rejected even when crossBranchAllowed=true
    const nonFloaterList = await o.query<HrSelfShiftOpenSlotListResult>(o.nonFloater, 'hr.self.shift.open_slot.list', {
      weekStart: monDate,
    });
    expect(nonFloaterList.slots.find((s) => s.id === raceSlot.id)).toMatchObject({
      eligible: false,
      ineligibleReason: 'cross_branch_disallowed',
    });
    await expect(
      o.exec(o.nonFloater, 'hr.self.shift.open_claim.submit', { openSlotId: raceSlot.id }),
    ).rejects.toMatchObject({ status: 409 });

    // 5b. PDPL content-free notification & ludy_messenger delivery verification
    const deliveries = await adminPool.query<{ id: string; kind: string; summary_meta: Record<string, unknown> }>(
      `SELECT id, kind, summary_meta
         FROM ludy_hr.chat_delivery
        WHERE org_id = $1 AND kind = 'open_shift_floater_broadcast'
        ORDER BY created_at DESC`,
      [o.orgId],
    );
    expect(deliveries.rows).toHaveLength(1);
    assertPdplContentFree('chat_delivery.summary_meta', deliveries.rows[0]!.summary_meta);

    const jobResult = await runHrChatJob(
      { runtime: workerRt, broker: null, publicUrl: 'https://app.ludy.vn' },
      { orgId: o.orgId, id: deliveries.rows[0]!.id },
    );
    expect(jobResult).toBe('sent');

    const msgList = await o.query<MessengerMessageListResult>(o.owner, 'messenger.message.list', {
      channelId: messengerCh.id,
      limit: 10,
    });
    expect(msgList.items).toHaveLength(1);
    expect(msgList.items[0]!.senderKind).toBe('system');
    assertPdplContentFree('ludy_messenger open_shift_floater_broadcast message', msgList.items[0]!.body);

    // Verify any outbox notifications emitted for this org also pass PDPL content-free checks
    const outboxRows = await adminPool.query<{ type: string; payload: unknown }>(
      `SELECT type, payload FROM ludy_kernel.outbox_event WHERE org_id = $1`,
      [o.orgId],
    );
    for (const row of outboxRows.rows) {
      assertPdplContentFree(`outbox_event ${row.type}`, row.payload);
    }

    // 5c. Advisory-locked slot capacity under concurrent approvals (slotsNeeded = 1, 2 eligible floaters race)
    const claimA = await o.exec<HrSelfShiftOpenClaimResult>(o.floaterA, 'hr.self.shift.open_claim.submit', {
      openSlotId: raceSlot.id,
    });
    const claimB = await o.exec<HrSelfShiftOpenClaimResult>(o.floaterB, 'hr.self.shift.open_claim.submit', {
      openSlotId: raceSlot.id,
    });

    const raceResults = await Promise.allSettled([
      o.exec<HrShiftOpenClaimDecisionResult>(o.mgrQ1, 'hr.shift.open_claim.approve', { claimId: claimA.id }),
      o.exec<HrShiftOpenClaimDecisionResult>(o.mgrQ1, 'hr.shift.open_claim.approve', { claimId: claimB.id }),
    ]);
    const fulfilled = raceResults.filter((r) => r.status === 'fulfilled');
    const rejected = raceResults.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ status: 409 });

    // Confirm exact DB invariant: 1 approved claim, 1 auto-rejected claim, slot filled, exactly 1 assignment for that slot
    const dbClaims = await adminPool.query<{ status: string }>(
      `SELECT status FROM ludy_hr.shift_open_claim WHERE org_id = $1 AND open_slot_id = $2 ORDER BY status`,
      [o.orgId, raceSlot.id],
    );
    expect(dbClaims.rows.map((r) => r.status)).toEqual(['approved', 'rejected']);

    const dbSlot = await adminPool.query<{ status: string }>(
      `SELECT status FROM ludy_hr.shift_open_slot WHERE org_id = $1 AND id = $2`,
      [o.orgId, raceSlot.id],
    );
    expect(dbSlot.rows[0]?.status).toBe('filled');

    const dbSlotAssignments = await adminPool.query<{ employee_id: string }>(
      `SELECT employee_id
         FROM ludy_hr.shift_assignment
        WHERE org_id = $1
          AND work_location_id = $2
          AND shift_template_id = $3
          AND work_date = $4::date`,
      [o.orgId, locQ1.id, afternoonTpl.id, monDate],
    );
    expect(dbSlotAssignments.rows).toHaveLength(1);

    // Single-shift-per-day constraint (shift_assignment_entity_emp_date_uq) prevents cross-branch double-booking
    const winnerEmpId = dbSlotAssignments.rows[0]!.employee_id;
    await expect(
      adminPool.query(
        `INSERT INTO ludy_hr.shift_assignment
           (org_id, legal_entity_id, employee_id, work_location_id, shift_template_id, work_date, publish_status, created_by)
         VALUES ($1, $2, $3, $4, $5, $6::date, 'draft', $7)`,
        [o.orgId, o.leDefault, winnerEmpId, locQ7.id, morningTpl.id, monDate, o.owner],
      ),
    ).rejects.toMatchObject({ code: '23505' });

    // 5d. Art. 109 < 12h rest guard on cross-branch open-slot eligibility & branchGaps candidate ranking
    // Assign empFloaterA to Tuesday night shift (22:00-06:00 ending Wed 06:00 -> 0h rest before Wed CA_SANG 06:00-14:00)
    await o.exec<HrShiftAssignmentView>(o.admin, 'hr.shift.assignment.upsert', {
      employeeId: empFloaterA,
      workLocationId: locQ7.id,
      shiftTemplateId: nightTpl.id,
      workDate: tueDate,
      publishStatus: 'published',
    });
    const wedMorningSlot = await o.exec<HrShiftOpenSlotView>(o.admin, 'hr.shift.open_slot.create', {
      shiftTemplateId: morningTpl.id,
      workLocationId: locQ1.id,
      workDate: wedDate,
      slotsNeeded: 1,
      crossBranchAllowed: true,
    });
    await o.exec(o.admin, 'hr.shift.staffingTarget.upsert', {
      workLocationId: locQ1.id,
      shiftTemplateId: morningTpl.id,
      dayOfWeek: 3, // Wednesday
      minHeadcount: 1,
      targetHeadcount: 2,
    });

    const floaterAListWed = await o.query<HrSelfShiftOpenSlotListResult>(o.floaterA, 'hr.self.shift.open_slot.list', {
      weekStart: monDate,
    });
    expect(floaterAListWed.slots.find((s) => s.id === wedMorningSlot.id)).toMatchObject({
      eligible: false,
      ineligibleReason: 'short_rest',
    });
    await expect(
      o.exec(o.floaterA, 'hr.self.shift.open_claim.submit', { openSlotId: wedMorningSlot.id }),
    ).rejects.toMatchObject({ status: 409 });

    const wedGaps = await o.query<HrShiftCoverageBranchGapsResult>(o.admin, 'hr.shift.coverage.branchGaps', {
      workLocationId: locQ1.id,
      dateFrom: wedDate,
      dateTo: wedDate,
      includeCandidates: true,
    });
    expect(wedGaps.gaps).toHaveLength(1);
    expect(wedGaps.gaps[0]!.candidates.some((c) => c.employeeId === empFloaterA)).toBe(false);
    expect(wedGaps.gaps[0]!.candidates.some((c) => c.employeeId === empFloaterB && c.isCrossBranch === true)).toBe(true);

    // 5e. Ly deterministic llmCost: 0 coverage & OT alerts work identically with AI off and perform zero autonomous mutations
    // Push empQ1 above 12h daily combined cap on monDate (8h shift + 5h OT) to trigger overtime-cap-risk watch
    const otSub = await o.exec<HrSelfOvertimeSubmitResult>(o.staffQ1, 'hr.self.overtime.submit', {
      workDate: monDate,
      hours: '5',
      dayType: 'weekday',
      reason: 'High traffic OT',
    });
    await o.exec<HrOvertimeActionResult>(o.admin, 'hr.overtime.approve_final', { requestId: otSub.requestId });

    const assignmentCountBefore = Number(
      (
        await adminPool.query<{ c: string }>(
          `SELECT count(*)::text AS c FROM ludy_hr.shift_assignment WHERE org_id = $1`,
          [o.orgId],
        )
      ).rows[0]!.c,
    );
    const claimCountBefore = Number(
      (
        await adminPool.query<{ c: string }>(
          `SELECT count(*)::text AS c FROM ludy_hr.shift_open_claim WHERE org_id = $1`,
          [o.orgId],
        )
      ).rows[0]!.c,
    );

    const aiPorts: HrShiftScheduleAiPorts = {
      readSource: (ask) => o.query<HrShiftScheduleAiSource>(o.admin, 'hr.shift.schedule_ai_source', ask),
      recordAudit: (auditInput) => o.exec(o.admin, 'hr.shift.schedule_ai', auditInput),
      isAiStopped: async () => true, // Kill switch ON -> forces deterministic AI-off path
    };
    const lyAiOff: HrShiftScheduleAiResult = await checkHrShiftScheduleWithLy(
      hrShiftScheduleAi(null, new DraftBudget()),
      aiPorts,
      rt,
      o.orgId,
      asUser(o.admin),
      { weekStart: monDate, language: 'en', withAi: true },
      { admit: async () => {}, record: async () => {} },
    );
    expect(lyAiOff.usedAi).toBe(false);
    expect(lyAiOff.tainted).toBe(true);
    expect(lyAiOff.counts.understaffedGapsCount).toBeGreaterThanOrEqual(2);
    expect(lyAiOff.counts.criticalUnderstaffedGapsCount).toBeGreaterThanOrEqual(2);
    expect(lyAiOff.counts.crossBranchFloaterCount).toBe(1);
    assertZeroSalaryFields('Ly AI-off schedule summary', lyAiOff);

    const actionFeed = await o.query<HrActionFeedResult>(o.admin, 'hr.action_feed', {
      now: '2027-09-06T02:00:00.000Z',
      windowDays: 30,
    });
    expect(actionFeed.llmCost).toBe(0);
    expect(actionFeed.items.find((i) => i.id === 'shift-understaffed')).toMatchObject({
      category: 'shift_understaffed',
      severity: 'critical',
      href: '/hr/attendance',
    });
    expect(actionFeed.items.find((i) => i.id === 'overtime-cap-risk')).toMatchObject({
      category: 'overtime_cap_risk',
      severity: 'critical',
      href: '/hr/attendance',
    });

    // Confirm Ly & hr.action_feed performed zero autonomous mutations to shifts or claims (human approval required)
    const assignmentCountAfter = Number(
      (
        await adminPool.query<{ c: string }>(
          `SELECT count(*)::text AS c FROM ludy_hr.shift_assignment WHERE org_id = $1`,
          [o.orgId],
        )
      ).rows[0]!.c,
    );
    const claimCountAfter = Number(
      (
        await adminPool.query<{ c: string }>(
          `SELECT count(*)::text AS c FROM ludy_hr.shift_open_claim WHERE org_id = $1`,
          [o.orgId],
        )
      ).rows[0]!.c,
    );
    expect(assignmentCountAfter).toBe(assignmentCountBefore);
    expect(claimCountAfter).toBe(claimCountBefore);
  }, 180_000);
});
