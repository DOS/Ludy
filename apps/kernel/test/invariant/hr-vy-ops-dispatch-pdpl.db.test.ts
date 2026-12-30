// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security, PDPL, pre-exit disclosure, and tenancy invariants for Wave 40-4 (#13968):
// Vy -> HR PDPL-safe operational dispatch (`hr.vy_ops.readiness` and `hr.vy_ops.dispatch`).
// Verifies on real PostgreSQL 17 login role `ludy_app`:
// - All 4 monthly SME packs run end to end: payroll_close_readiness_pack, probation_contract_renewal_pack,
//   onboarding_offboarding_gaps_pack, attendance_approval_triage_pack.
// - Strict PDPL boundary: zero employee names, zero raw employee UUIDs, zero salaries/wages,
//   zero CCCD/phone/address/job_title/bank codes, zero hr_contract text, zero `is_sensitive = true`
//   journey items, zero erased employees, and zero undisclosed exit items (`ended_on IS NULL`, #13735).
// - Authorization refusals matching `hr_operations_pulse`:
//   - member & viewer -> 403 FORBIDDEN
//   - cross-admin expectedOwnerUserId -> 403 FORBIDDEN
//   - NULL expectedOwnerUserId -> 409 ROUTINE_OWNER_INELIGIBLE
//   - member_vy agent context -> 403 FORBIDDEN (member_vy_sealed_closed)
//   - company & member MCP grants -> 403 FORBIDDEN (mcp_sealed_closed)
//   - cross-org legalEntityId -> 404 HR_LEGAL_ENTITY_NOT_FOUND
//   - legalEntityId outside restricted admin scope -> 403 FORBIDDEN
// - Optional `stageTasks: true` creates strictly PDPL-safe internal review tasks via Runtime.execute().
// - Zero auto-approve, zero auto-terminate, zero outbound Email/Zalo/SMS sends.
// Part of the invariant suite: imports only code under test and ./fixtures/.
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
  createDbClient,
  createDbPool,
  dropTestDatabase,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Wave 40-4 Vy -> HR PDPL-safe operational dispatch invariants (#13968)', () => {
  const dbName = `ludy_inv_hr_vy_ops_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let dbPool: pg.Pool;
  let workerPool: pg.Pool;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgA = '';
  let orgB = '';
  let entityA1 = '';
  let entityA2 = '';
  let entityB1 = '';

  const users = { ownerA: '', adminA: '', adminB: '', memberA: '', viewerA: '', ownerB: '' };
  let companyGrantA = '';
  let memberGrantA = '';

  const privateNameA = 'Tran Thi Private 13968';
  const privatePhoneA = '0987654321';
  const privateAddressA = '456 Duong Bao Mat Q3';
  const privateJobTitleA = 'Secret Staff Engineer';
  const privateSalaryA = '99112233';
  const privateProbationWageA = '88112233';
  const privateSensitiveTitle = 'SENSITIVE-DISCIPLINE-13968';
  const privatePreExitTitle = 'PRE-EXIT-SECRET-13968';
  const privateDisclosedExitTitle = 'DISCLOSED-EXIT-LAPTOP-13968';
  const privateOnboardingTitle = 'ONBOARDING-BADGE-13968';
  const privateLeaveReason = 'PRIVATE-MEDICAL-LEAVE-13968';
  const privateBankCode = 'TECHCOMBANK';

  let empActiveA1 = '';
  let empPreExitA1 = '';
  let empDisclosedExitA1 = '';
  let empErasedA1 = '';
  let empActiveA2 = '';
  let empRenewedFutureA1 = '';
  let empPast30A1 = '';
  let empArt20ExcA1 = '';
  let empTermReviewA1 = '';
  let empActiveB1 = '';

  const browser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const companyMcp = (userId: string, grantId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Vy MCP', scopes: ['ludy.read'], kind: 'company' },
  });
  const memberMcp = (userId: string, grantId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Member MCP', scopes: ['ludy.read'], kind: 'member' },
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function expectRefused(promise: Promise<unknown>, status: number, code?: string): Promise<DomainError> {
    try {
      await promise;
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError);
      const de = err as DomainError;
      expect(de.status).toBe(status);
      if (code) expect(de.code).toBe(code);
      return de;
    }
    throw new Error(`Expected refusal with status ${status}${code ? ` (${code})` : ''}`);
  }

  function assertNoPdplLeak(payload: unknown): void {
    const text = JSON.stringify(payload);
    for (const forbidden of [
      privateNameA,
      privatePhoneA,
      privateAddressA,
      privateJobTitleA,
      privateSalaryA,
      privateProbationWageA,
      privateSensitiveTitle,
      privatePreExitTitle,
      privateDisclosedExitTitle,
      privateOnboardingTitle,
      privateLeaveReason,
      privateBankCode,
      empActiveA1,
      empPreExitA1,
      empDisclosedExitA1,
      empErasedA1,
      empActiveA2,
      empRenewedFutureA1,
      empPast30A1,
      empArt20ExcA1,
      empTermReviewA1,
      empActiveB1,
    ]) {
      expect(text, `leaked forbidden PDPL value: ${forbidden}`).not.toContain(forbidden);
    }
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    appUrl.password = 'test-app-pw';
    dbPool = createDbPool({ connectionString: appUrl.toString(), max: 6 }, dbIds);
    const db = createDb(dbPool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.test' }), ...hrQueries],
    });

    const workerUrl = new URL(adminUrl);
    workerUrl.username = dbIds ? dbIds.roleName('ludy_worker') : 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 4 }, dbIds);
    const workerDb = createDb(workerPool);
    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.test' }), ...hrQueries],
    });

    for (const key of Object.keys(users) as Array<keyof typeof users>) {
      users[key] = await upsertIdentity(db, {
        issuer: 'hr-vy-ops-pdpl',
        subject: key,
        email: `${key}@hr-vy-ops.test`,
        name: null,
      });
    }

    orgA = (await createOrg(runtime, browser(users.ownerA), 'Org A 13968')).orgId;
    orgB = (await createOrg(runtime, browser(users.ownerB), 'Org B 13968')).orgId;

    entityA2 = randomUUID();
    companyGrantA = randomUUID();
    memberGrantA = randomUUID();
    empActiveA1 = randomUUID();
    empPreExitA1 = randomUUID();
    empDisclosedExitA1 = randomUUID();
    empErasedA1 = randomUUID();
    empActiveA2 = randomUUID();
    empRenewedFutureA1 = randomUUID();
    empPast30A1 = randomUUID();
    empArt20ExcA1 = randomUUID();
    empTermReviewA1 = randomUUID();
    empActiveB1 = randomUUID();

    const vnToday = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
    const addDays = (baseIso: string, delta: number) => {
      const [y, m, d] = baseIso.split('-').map(Number);
      return new Date(Date.UTC(y!, m! - 1, d! + delta)).toISOString().slice(0, 10);
    };
    const yesterday = addDays(vnToday, -1);
    const in5Days = addDays(vnToday, 5);
    const in20Days = addDays(vnToday, 20);
    const monthVn = vnToday.slice(0, 7);

    await admin(async (c) => {
      entityA1 = (
        await c.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
          [orgA],
        )
      ).rows[0]!.id;
      entityB1 = (
        await c.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
          [orgB],
        )
      ).rows[0]!.id;
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, is_default, created_by)
         VALUES ($1, $2, 'Org A Branch 2', false, $3)`,
        [orgA, entityA2, users.ownerA],
      );
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'admin'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
        [orgA, users.adminA, users.adminB, users.memberA, users.viewerA],
      );
      await c.query(`UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1`, [orgA]);
      await c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
         VALUES ($1, $2, $3, $4, 'Vy MCP', 'client.example.com', ARRAY['ludy.read'], $5, now(), now() + interval '30 days', $3, 'company')`,
        [orgA, companyGrantA, users.ownerA, `client-${companyGrantA}`, `oauth-${companyGrantA}`],
      );
      await c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $4, 'Member MCP', 'client.example.com', ARRAY['ludy.read'], $5, now(), now() + interval '30 days', $3, 'member', $3)`,
        [orgA, memberGrantA, users.ownerA, `client-${memberGrantA}`, `oauth-${memberGrantA}`],
      );

      await c.query(
        `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, phone, address, job_title, status, ended_on, erased_at, bank_code, created_by)
         VALUES
           ($1, $2, $3, $4, $5, $6, $7, 'active', NULL, NULL, $8, $9),
           ($1, $10, $3, 'Pre Exit Emp', NULL, NULL, NULL, 'active', NULL, NULL, NULL, $9),
           ($1, $11, $3, 'Disclosed Exit Emp', NULL, NULL, NULL, 'ended', $12, NULL, NULL, $9),
           ($1, $13, $3, 'Erased Emp', NULL, NULL, NULL, 'ended', '2015-01-01'::date, now(), NULL, $9),
           ($1, $14, $15, 'Branch 2 Emp', NULL, NULL, NULL, 'active', NULL, NULL, NULL, $9),
           ($1, $20, $3, 'Renewed Future Emp', NULL, NULL, NULL, 'active', NULL, NULL, NULL, $9),
           ($1, $21, $3, 'Past 30d Emp', NULL, NULL, NULL, 'active', NULL, NULL, NULL, $9),
           ($1, $22, $3, 'Art20 Exc Emp', NULL, NULL, NULL, 'active', NULL, NULL, NULL, $9),
           ($1, $23, $3, 'Term Review Emp', NULL, NULL, NULL, 'active', NULL, NULL, NULL, $9),
           ($16, $17, $18, 'Org B Emp', NULL, NULL, NULL, 'active', NULL, NULL, NULL, $19)`,
        [
          orgA, empActiveA1, entityA1, privateNameA, privatePhoneA, privateAddressA, privateJobTitleA, privateBankCode, users.ownerA,
          empPreExitA1,
          empDisclosedExitA1, yesterday,
          empErasedA1,
          empActiveA2, entityA2,
          orgB, empActiveB1, entityB1, users.ownerB,
          empRenewedFutureA1,
          empPast30A1,
          empArt20ExcA1,
          empTermReviewA1,
        ],
      );

      const in21Days = addDays(vnToday, 21);
      const past40Days = addDays(vnToday, -40);
      const past400Days = addDays(vnToday, -400);
      const art20ExcEmploymentId = randomUUID();
      await c.query(
        `INSERT INTO ludy_hr.payroll_employment (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, probation_wage, probation_end_on, contract_end_on, created_by)
         VALUES
           ($1, $2, $3, $4, $5, 'fixed_term', 'I', $6, $7, $8, $9, $10),
           ($1, $19, $3, $4, $20, 'fixed_term', 'I', $6, $7, $8, $9, $10),
           ($1, $11, $12, $13, $5, 'fixed_term', 'I', 45000000, NULL, NULL, $9, $10),
           ($1, $21, $3, $22, $5, 'fixed_term', 'I', 40000000, 35000000, $8, $9, $10),
           ($1, $23, $3, $22, $24, 'indefinite', 'I', 42000000, NULL, NULL, NULL, $10),
           ($1, $25, $3, $26, $27, 'fixed_term', 'I', 30000000, NULL, NULL, $28, $10),
           ($1, $29, $3, $30, $27, 'fixed_term', 'I', 30000000, NULL, NULL, $28, $10),
           ($1, $31, $3, $32, $27, 'fixed_term', 'I', 30000000, NULL, $8, $9, $10),
           ($14, $15, $16, $17, $5, 'fixed_term', 'I', 55000000, NULL, $8, NULL, $18)`,
        [
          orgA, randomUUID(), entityA1, empActiveA1, yesterday, privateSalaryA, privateProbationWageA, in5Days, in20Days, users.ownerA,
          randomUUID(), entityA2, empActiveA2,
          orgB, randomUUID(), entityB1, empActiveB1, users.ownerB,
          randomUUID(), vnToday,
          randomUUID(), empRenewedFutureA1,
          randomUUID(), in21Days,
          randomUUID(), empPast30A1, past400Days, past40Days,
          art20ExcEmploymentId, empArt20ExcA1,
          randomUUID(), empTermReviewA1,
        ],
      );
      await c.query(
        `INSERT INTO ludy_hr.contract_addendum (org_id, id, legal_entity_id, employee_id, employment_id, addendum_number, effective_on, change_summary, status, issued_at, created_by)
         VALUES ($1, $2, $3, $4, $5, 'ART20-EXC-001', $6, 'Statutory Art. 20 exception', 'issued', now(), $7)`,
        [orgA, randomUUID(), entityA1, empArt20ExcA1, art20ExcEmploymentId, vnToday, users.ownerA],
      );
      await c.query(
        `INSERT INTO ludy_hr.probation_review (org_id, id, legal_entity_id, employee_id, period_start, period_end, decision, decided_at, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, 'terminate', now(), $7)`,
        [orgA, randomUUID(), entityA1, empTermReviewA1, past400Days, vnToday, users.ownerA],
      );

      await c.query(
        `INSERT INTO ludy_hr.leave_request (org_id, id, legal_entity_id, employee_id, month, start_on, end_on, kind, days, status, reason)
         VALUES
           ($1, $2, $3, $4, $5, $6, $6, 'annual_leave', 1, 'pending_l1', $7),
           ($1, $8, $9, $10, $5, $6, $6, 'annual_leave', 1, 'pending_final', 'Branch 2 leave'),
           ($11, $12, $13, $14, $5, $6, $6, 'annual_leave', 1, 'pending_l1', 'Org B leave')`,
        [
          orgA, randomUUID(), entityA1, empActiveA1, monthVn, vnToday, privateLeaveReason,
          randomUUID(), entityA2, empActiveA2,
          orgB, randomUUID(), entityB1, empActiveB1,
        ],
      );

      // Journey items verifying #13735 exit disclosure and sensitive exclusion.
      await c.query(
        `INSERT INTO ludy_hr.employee_journey_item
           (org_id, id, legal_entity_id, employee_id, journey_kind, milestone, category, title, owner_role, due_on, status, is_sensitive, created_by)
         VALUES
           ($1, $2, $3, $4, 'onboarding', 'day_1', 'equipment', $5, 'it', $6, 'pending', false, $7),
           ($1, $8, $3, $4, 'onboarding', 'day_60', 'compliance', $9, 'hr', $6, 'pending', true, $7),
           ($1, $10, $3, $11, 'exit', 'exit', 'knowledge_transfer', $12, 'manager', $6, 'pending', false, $7),
           ($1, $13, $3, $14, 'exit', 'exit', 'equipment', $15, 'it', $16, 'pending', false, $7),
           ($1, $17, $3, $14, 'exit', 'exit', 'final_pay', $9, 'finance', $6, 'pending', true, $7),
           ($1, $18, $3, $19, 'onboarding', 'day_1', 'paperwork', 'Erased item', 'hr', $6, 'pending', false, $7),
           ($20, $21, $22, $23, 'onboarding', 'day_1', 'paperwork', 'Org B item', 'hr', $6, 'pending', false, $24)`,
        [
          orgA, randomUUID(), entityA1, empActiveA1, privateOnboardingTitle, yesterday, users.ownerA,
          randomUUID(), privateSensitiveTitle,
          randomUUID(), empPreExitA1, privatePreExitTitle,
          randomUUID(), empDisclosedExitA1, privateDisclosedExitTitle, in5Days,
          randomUUID(),
          randomUUID(), empErasedA1,
          orgB, randomUUID(), entityB1, empActiveB1, users.ownerB,
        ],
      );
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.all([dbPool?.end(), workerPool?.end()]);
    if (!ADMIN) return;
    await dropTestDatabase(ADMIN, dbName);
  }, 60_000);

  it('refuses member, viewer, cross-admin, NULL owner, MCP grants, member_vy agent, and cross-org entities', async () => {
    // Non-admin roles
    await expectRefused(
      runtime.query(HR_VY_OPS_READINESS_QUERY, {}, { actor: browser(users.memberA), orgId: orgA }),
      403,
    );
    await expectRefused(
      runtime.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'attendance_approval_triage_pack' },
        { actor: browser(users.memberA), orgId: orgA },
      ),
      403,
    );
    await expectRefused(
      runtime.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'attendance_approval_triage_pack' },
        { actor: browser(users.viewerA), orgId: orgA },
      ),
      403,
    );

    // Cross-admin (403) and NULL owner (409) matching hr_operations_pulse semantics
    await expectRefused(
      runtime.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'attendance_approval_triage_pack', expectedOwnerUserId: users.adminA },
        { actor: browser(users.adminB), orgId: orgA },
      ),
      403,
      'FORBIDDEN',
    );
    await expectRefused(
      runtime.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'attendance_approval_triage_pack', expectedOwnerUserId: null },
        { actor: browser(users.adminA), orgId: orgA },
      ),
      409,
      'ROUTINE_OWNER_INELIGIBLE',
    );

    // MCP sealed closed (company + member grants)
    await expectRefused(
      runtime.query(HR_VY_OPS_READINESS_QUERY, {}, { actor: companyMcp(users.ownerA, companyGrantA), orgId: orgA }),
      403,
    );
    await expectRefused(
      runtime.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'attendance_approval_triage_pack' },
        { actor: memberMcp(users.ownerA, memberGrantA), orgId: orgA },
      ),
      403,
    );

    // member_vy sealed closed
    const started = await workerRuntime.execute<{ agentId: string; runId: string }>(
      'kernel.member_vy.run.start_daily',
      { userId: users.ownerA, feature: 'vy.routine_run', subjectId: randomUUID() },
      { actor: { type: 'system', component: 'vy.routines.worker' }, orgId: orgA },
    );
    const vyRt = memberVyRuntime(workerRuntime, orgA, { agentId: started.agentId, runId: started.runId });
    await expectRefused(vyRt.query(HR_VY_OPS_READINESS_QUERY, {}), 403);
    await expectRefused(
      vyRt.execute(HR_VY_OPS_DISPATCH_COMMAND, { kind: 'attendance_approval_triage_pack' }),
      403,
    );

    // Cross-org entity refused cleanly with 404
    await expectRefused(
      runtime.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'attendance_approval_triage_pack', legalEntityId: entityB1 },
        { actor: browser(users.ownerA), orgId: orgA },
      ),
      404,
      'HR_LEGAL_ENTITY_NOT_FOUND',
    );

    // Restricted member assigned only to entityA1 is refused 403 FORBIDDEN on entityA2
    // (owner/admin always hold le_scope = ['*'] per enter_context).
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [orgA, users.memberA, entityA1, users.ownerA],
      ),
    );
    await expectRefused(
      runtime.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'attendance_approval_triage_pack', legalEntityId: entityA2 },
        { actor: browser(users.memberA), orgId: orgA },
      ),
      403,
      'FORBIDDEN',
    );
  });

  it('runs all 4 monthly SME packs with strict PDPL zero-leakage, #13735 exit disclosure, and safe task staging', async () => {
    const owner = browser(users.ownerA);

    const readiness = await runtime.query<HrVyOpsReadinessResult>(
      HR_VY_OPS_READINESS_QUERY,
      {},
      { actor: owner, orgId: orgA },
    );
    expect(readiness.appEnabled).toBe(true);
    expect(readiness.supportedPacks.length).toBeGreaterThanOrEqual(4);
    expect(readiness.supportedPacks).toEqual(
      expect.arrayContaining([
        'payroll_close_readiness_pack',
        'probation_contract_renewal_pack',
        'onboarding_offboarding_gaps_pack',
        'attendance_approval_triage_pack',
      ]),
    );

    // 1. payroll_close_readiness_pack (with a real seeded draft payroll run -> hasRun: true)
    const vnMonth = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 7);
    const runId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_hr.payroll_run (org_id, id, legal_entity_id, month, status, working_days)
         VALUES ($1, $2, $3, $4, 'draft', 22)`,
        [orgA, runId, entityA1, vnMonth],
      ),
    );
    const payrollPack = await runtime.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_close_readiness_pack', month: vnMonth },
      { actor: owner, orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(payrollPack.pack.kind).toBe('payroll_close_readiness_pack');
    expect(payrollPack.legalEntityId).toBe(entityA1);
    if (payrollPack.pack.kind === 'payroll_close_readiness_pack') {
      expect(payrollPack.pack.variance.hasRun).toBe(true);
    }
    expect(payrollPack.autoApproved).toBe(0);
    expect(payrollPack.autoTerminated).toBe(0);
    expect(payrollPack.outboundSendsCreated).toBe(0);
    expect(payrollPack.requiresHumanApproval).toBe(true);
    assertNoPdplLeak(payrollPack);

    // 2. probation_contract_renewal_pack (horizonDays: 90 exercises full range without silent 60d cap)
    const probPack = await runtime.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'probation_contract_renewal_pack', horizonDays: 90, stageTasks: true },
      { actor: owner, orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(probPack.pack.kind).toBe('probation_contract_renewal_pack');
    if (probPack.pack.kind === 'probation_contract_renewal_pack') {
      expect(probPack.pack.horizonDays).toBe(90);
      // Expiring: empActiveA1 + empActiveA2 (empRenewedFutureA1 skipped by renewedFuture, empTermReviewA1 skipped by terminate).
      expect(probPack.pack.counts.contractExpiringCount).toBe(2);
      // Expired: empPast30A1 + empArt20ExcA1. Only empPast30A1 triggers Art. 20 (empArt20ExcA1 suppressed by ART20- addendum).
      expect(probPack.pack.counts.contractExpiredCount).toBe(2);
      expect(probPack.pack.counts.art20MustConvertCount).toBe(1);
      expect(probPack.pack.counts.probationEndWarningCount).toBe(1);
      expect(probPack.pack.counts.probationEndingCount).toBe(0);
      expect(probPack.pack.alerts.every((a) => /^E\d+$/.test(a.alias))).toBe(true);
    }
    expect(probPack.stagedTaskIds).toHaveLength(1);
    assertNoPdplLeak(probPack);

    // Verify staged task row in DB is a generic zero-count admin-only reminder (zero HR counts or PDPL values)
    const stagedRows = await admin((c) =>
      c.query<{ title: string; description: string | null }>(
        `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 AND id = ANY($2::uuid[])`,
        [orgA, probPack.stagedTaskIds],
      ),
    );
    expect(stagedRows.rows).toHaveLength(1);
    expect(stagedRows.rows[0]!.title).not.toMatch(/\d/);
    expect(stagedRows.rows[0]!.description ?? '').not.toMatch(/\d/);
    assertNoPdplLeak(stagedRows.rows);

    // 3. onboarding_offboarding_gaps_pack (#13735 exit disclosure enforced for 'all' and 'exit')
    const journeyPack = await runtime.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'onboarding_offboarding_gaps_pack', journeyFilter: 'all' },
      { actor: owner, orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(journeyPack.pack.kind).toBe('onboarding_offboarding_gaps_pack');
    if (journeyPack.pack.kind === 'onboarding_offboarding_gaps_pack') {
      expect(journeyPack.pack.counts).toEqual({
        totalPending: 2,
        totalOverdue: 1,
        onboardingPending: 1,
        onboardingOverdue: 1,
        exitPending: 1,
        exitOverdue: 0,
      });
    }
    assertNoPdplLeak(journeyPack);

    const exitOnlyPack = await runtime.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'onboarding_offboarding_gaps_pack', journeyFilter: 'exit' },
      { actor: owner, orgId: orgA, idempotencyKey: randomUUID() },
    );
    if (exitOnlyPack.pack.kind === 'onboarding_offboarding_gaps_pack') {
      expect(exitOnlyPack.pack.counts).toEqual({
        totalPending: 1,
        totalOverdue: 0,
        onboardingPending: 0,
        onboardingOverdue: 0,
        exitPending: 1,
        exitOverdue: 0,
      });
    }
    assertNoPdplLeak(exitOnlyPack);

    // 4. attendance_approval_triage_pack (entity-scoped and org-wide)
    const triageOrg = await runtime.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'attendance_approval_triage_pack' },
      { actor: owner, orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(triageOrg.pack.kind).toBe('attendance_approval_triage_pack');
    if (triageOrg.pack.kind === 'attendance_approval_triage_pack') {
      expect(triageOrg.pack.totalPending).toBe(2);
      expect(triageOrg.pack.counts.leave).toBe(2);
    }
    assertNoPdplLeak(triageOrg);

    const triageA1 = await runtime.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'attendance_approval_triage_pack', legalEntityId: entityA1 },
      { actor: owner, orgId: orgA, idempotencyKey: randomUUID() },
    );
    if (triageA1.pack.kind === 'attendance_approval_triage_pack') {
      expect(triageA1.pack.totalPending).toBe(1);
      expect(triageA1.pack.counts.leave).toBe(1);
    }
    assertNoPdplLeak(triageA1);
  });
});
