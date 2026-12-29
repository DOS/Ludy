// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security, PDPL, pre-exit disclosure, and tenancy invariants for Wave 37-3 (#13753):
// - Three strictly read-only HRM company-grant MCP queries (`hr.mcp.pending_approvals`,
//   `hr.mcp.lifecycle_alerts`, `hr.mcp.journey_gaps`) and Vy Routines `hr_operations_pulse`.
// - Keeps 100% of `ludy_hr.*` table RLS policies sealed while delegating reads to narrow
//   STABLE SECURITY DEFINER functions in schema `ludy_hr`.
// - Refuses member-bound grants, browser sessions, plain members, viewers, and cross-org/entity calls.
// - Stage 15 PDPL boundary: zero names, zero raw employee UUIDs, zero salaries/wages/rates,
//   zero CCCD/BHXH/tax IDs, zero bank numbers/codes, zero emails/phones/addresses, zero job titles,
//   zero confidential notes, zero `is_sensitive = true` journey items, and zero `exit` items
//   where `ended_on IS NULL`.
// Part of the invariant suite: imports only code under test and test/invariant fixtures.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { DomainError, Runtime, memberVyRuntime, type SystemActor, type UserActor } from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SYSTEM_ACTOR: SystemActor = { type: 'system', component: 'vy.routines.worker' };
const DEFINERS = [
  'ludy_hr.mcp_pending_approvals_counts(uuid, uuid)',
  'ludy_hr.mcp_lifecycle_alerts(uuid, uuid, date, integer)',
  'ludy_hr.mcp_journey_gaps(uuid, uuid, date, text)',
  'ludy_hr.vy_routine_hr_pulse_counts(uuid, uuid[], date)',
] as const;

suite('Wave 37-3 HR MCP read-only tools & Vy pulse PDPL invariants (#13753)', () => {
  const dbName = `ludy_hr_mcp_pdpl_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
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

  const users = { ownerA: '', adminA: '', memberA: '', viewerA: '', ownerB: '' };
  let companyGrantA = '';
  let memberGrantA = '';

  const privateNameA = 'Nguyen Van Private 13753';
  const privatePhoneA = '0000111222';
  const privateAddressA = '123 Duong Bao Mat Q1';
  const privateJobTitleA = 'Private Principal Architect';
  const privateSalaryA = '88776655';
  const privateProbationWageA = '77665544';
  const privateSensitiveTitle = 'SENSITIVE-PAY-REVIEW-13753';
  const privatePreExitTitle = 'PRE-EXIT-HANDOVER-13753';
  const privateDisclosedExitTitle = 'DISCLOSED-EXIT-BADGE-13753';
  const privateOnboardingTitle = 'ONBOARDING-LAPTOP-13753';
  const privateLeaveReason = 'PRIVATE-LEAVE-REASON-13753';
  let empActiveA1 = '';
  let empResolvedA1 = '';
  let empPreExitA1 = '';
  let empDisclosedExitA1 = '';
  let empErasedA1 = '';
  let empActiveA2 = '';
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

  async function expectRefused(promise: Promise<unknown>, status: number): Promise<DomainError> {
    try {
      await promise;
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError);
      const de = err as DomainError;
      expect(de.status).toBe(status);
      return de;
    }
    throw new Error(`Expected refusal with status ${status}`);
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
      empActiveA1,
      empResolvedA1,
      empPreExitA1,
      empDisclosedExitA1,
      empErasedA1,
      empActiveA2,
      empActiveB1,
    ]) {
      expect(text, `leaked forbidden value: ${forbidden}`).not.toContain(forbidden);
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
        issuer: 'hr-mcp-pdpl',
        subject: key,
        email: `${key}@hr-mcp-pdpl.test`,
        name: null,
      });
    }

    const createdA = await createOrg(runtime, browser(users.ownerA), 'Org A');
    orgA = createdA.orgId;
    const createdB = await createOrg(runtime, browser(users.ownerB), 'Org B');
    orgB = createdB.orgId;

    entityA2 = randomUUID();
    companyGrantA = randomUUID();
    memberGrantA = randomUUID();
    empActiveA1 = randomUUID();
    empResolvedA1 = randomUUID();
    empPreExitA1 = randomUUID();
    empDisclosedExitA1 = randomUUID();
    empErasedA1 = randomUUID();
    empActiveA2 = randomUUID();
    empActiveB1 = randomUUID();

    const vnToday = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
    const addDays = (baseIso: string, delta: number) => {
      const [y, m, d] = baseIso.split('-').map(Number);
      return new Date(Date.UTC(y!, m! - 1, d! + delta)).toISOString().slice(0, 10);
    };
    const yesterday = addDays(vnToday, -1);
    const in5Days = addDays(vnToday, 5);
    const in20Days = addDays(vnToday, 20);
    const in21Days = addDays(vnToday, 21);
    const in60Days = addDays(vnToday, 60);
    const in365Days = addDays(vnToday, 365);
    const monthVn = vnToday.slice(0, 7);

    await admin(async (c) => {
      const leA = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [orgA],
      );
      entityA1 = leA.rows[0]!.id;
      const leB = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [orgB],
      );
      entityB1 = leB.rows[0]!.id;
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, is_default, created_by)
         VALUES ($1, $2, 'Org A Branch 2', false, $3)`,
        [orgA, entityA2, users.ownerA],
      );
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
        [orgA, users.adminA, users.memberA, users.viewerA],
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

      // Employees across orgA (A1/A2) and orgB (B1)
      await c.query(
        `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, phone, address, job_title, status, ended_on, erased_at, bank_code, created_by)
         VALUES
           ($1, $2, $3, $4, $5, $6, $7, 'active', NULL, NULL, 'VCB', $8),
           ($1, $19, $3, 'Resolved Emp', NULL, NULL, NULL, 'active', NULL, NULL, NULL, $8),
           ($1, $9, $3, 'Pre Exit Emp', NULL, NULL, NULL, 'active', NULL, NULL, NULL, $8),
           ($1, $10, $3, 'Disclosed Exit Emp', NULL, NULL, NULL, 'ended', $11, NULL, NULL, $8),
           ($1, $12, $3, 'Erased Emp', NULL, NULL, NULL, 'ended', '2015-01-01'::date, now(), NULL, $8),
           ($1, $13, $14, 'Branch 2 Emp', NULL, NULL, NULL, 'active', NULL, NULL, NULL, $8),
           ($15, $16, $17, 'Org B Emp', NULL, NULL, NULL, 'active', NULL, NULL, NULL, $18)`,
        [
          orgA, empActiveA1, entityA1, privateNameA, privatePhoneA, privateAddressA, privateJobTitleA, users.ownerA,
          empPreExitA1,
          empDisclosedExitA1, yesterday,
          empErasedA1,
          empActiveA2, entityA2,
          orgB, empActiveB1, entityB1, users.ownerB,
          empResolvedA1,
        ],
      );

      // Employment terms with sensitive salary amounts (must NEVER leak)
      // empResolvedA1 has a recorded future conversion & renewal, so it MUST NOT trigger either alert.
      await c.query(
        `INSERT INTO ludy_hr.payroll_employment (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, probation_wage, probation_end_on, contract_end_on, created_by)
         VALUES
           ($1, $2, $3, $4, $5, 'fixed_term', 'I', $6, $7, $8, $9, $10),
           ($1, $20, $3, $21, $5, 'fixed_term', 'I', 40000000, 35000000, $8, $9, $10),
           ($1, $22, $3, $21, $23, 'fixed_term', 'I', 42000000, NULL, NULL, $24, $10),
           ($1, $11, $12, $13, $5, 'fixed_term', 'I', 45000000, NULL, NULL, $14, $10),
           ($15, $16, $17, $18, $5, 'fixed_term', 'I', 55000000, NULL, $8, NULL, $19)`,
        [
          orgA, randomUUID(), entityA1, empActiveA1, yesterday, privateSalaryA, privateProbationWageA, in5Days, in20Days, users.ownerA,
          randomUUID(), entityA2, empActiveA2, in60Days,
          orgB, randomUUID(), entityB1, empActiveB1, users.ownerB,
          randomUUID(), empResolvedA1,
          randomUUID(), in21Days, in365Days,
        ],
      );

      // Stale extend probation review on empActiveA2 (already converted: probation_end_on IS NULL)
      // MUST NOT resurrect probation_ending alerts in either MCP or Vy pulse readers.
      await c.query(
        `INSERT INTO ludy_hr.probation_review (org_id, id, legal_entity_id, employee_id, period_start, period_end, decision, extended_until, decided_at, created_by)
         VALUES ($1, $2, $3, $4, '2025-01-01'::date, '2025-03-01'::date, 'extend', $5, '2025-02-20T00:00:00Z'::timestamptz, $6)`,
        [orgA, randomUUID(), entityA2, empActiveA2, in5Days, users.ownerA],
      );

      // Pending approvals across tables (A1 + A2 + B1)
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
      await c.query(
        `INSERT INTO ludy_hr.employee_profile_change_request (org_id, id, legal_entity_id, employee_id, request_kind, proposed_bank_code, status)
         VALUES ($1, $2, $3, $4, 'bank_account', 'TCB', 'pending')`,
        [orgA, randomUUID(), entityA1, empActiveA1],
      );
      await c.query(
        `INSERT INTO ludy_hr.employment_letter_request (org_id, id, legal_entity_id, employee_id, letter_kind, include_salary, status)
         VALUES ($1, $2, $3, $4, 'income_verification', true, 'pending')`,
        [orgA, randomUUID(), entityA1, empActiveA1],
      );

      // Journey items:
      // 1) visible onboarding overdue (MUST COUNT)
      // 2) sensitive onboarding overdue (MUST EXCLUDE)
      // 3) pre-exit exit item where ended_on IS NULL (MUST EXCLUDE)
      // 4) disclosed exit item where ended_on IS NOT NULL (MUST COUNT)
      // 5) sensitive disclosed exit item (MUST EXCLUDE)
      // 6) erased employee onboarding item (MUST EXCLUDE)
      // 7) Org B onboarding item (MUST EXCLUDE)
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
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('pins all 4 ludy_hr definer functions to SECURITY DEFINER with safe search_path and ludy_tenant-only direct EXECUTE', async () => {
    const rows = await admin((c) =>
      c.query<{
        sig: string;
        prosecdef: boolean;
        proconfig: string[] | null;
        tenant_exec: boolean;
        pub_exec: boolean;
        direct_grantees: string[];
      }>(
        `SELECT
           p.oid::pg_catalog.regprocedure::text AS sig,
           p.prosecdef,
           p.proconfig,
           pg_catalog.has_function_privilege('ludy_tenant', p.oid, 'EXECUTE') AS tenant_exec,
           pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS pub_exec,
           ARRAY(
             SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::pg_catalog.regrole::text END
             FROM pg_catalog.aclexplode(p.proacl) a
             WHERE a.privilege_type = 'EXECUTE' AND a.grantee <> p.proowner
             ORDER BY 1 ASC
           ) AS direct_grantees
         FROM pg_catalog.pg_proc p
         WHERE p.oid = ANY($1::regprocedure[])
         ORDER BY sig ASC`,
        [DEFINERS],
      ),
    );
    expect(rows.rows).toHaveLength(DEFINERS.length);
    for (const r of rows.rows) {
      expect(r.prosecdef, r.sig).toBe(true);
      expect(r.proconfig, r.sig).toEqual(['search_path=pg_catalog, pg_temp']);
      expect(r.tenant_exec, r.sig).toBe(true);
      expect(r.pub_exec, r.sig).toBe(false);
      // Direct EXECUTE is granted strictly to ludy_tenant (ludy_app/ludy_worker inherit ludy_tenant;
      // org-app-public-definers.db.test.ts pins the catalog registration for ludy_app).
      expect(r.direct_grantees, r.sig).toEqual(['ludy_tenant']);
    }
  });

  it('refuses member-bound grants, browser sessions, and non-admin callers on all 3 HR MCP queries', async () => {
    const calls = [
      ['hr.mcp.pending_approvals', {}],
      ['hr.mcp.lifecycle_alerts', {}],
      ['hr.mcp.journey_gaps', {}],
    ] as const;

    for (const [name, input] of calls) {
      await expectRefused(runtime.query(name, input, { actor: memberMcp(users.ownerA, memberGrantA), orgId: orgA }), 403);
      await expectRefused(runtime.query(name, input, { actor: browser(users.ownerA), orgId: orgA }), 403);
      await expectRefused(runtime.query(name, input, { actor: browser(users.memberA), orgId: orgA }), 403);
      await expectRefused(runtime.query(name, input, { actor: browser(users.viewerA), orgId: orgA }), 403);
    }
  });

  it('returns PDPL-safe counts, masked aliases, and day buckets with strict org, entity, sensitive, and pre-exit isolation', async () => {
    const actor = companyMcp(users.ownerA, companyGrantA);

    const approvals = await runtime.query<Record<string, unknown>>('hr.mcp.pending_approvals', {}, { actor, orgId: orgA });
    expect(approvals.tainted).toBe(true);
    expect(approvals.totalPending).toBe(4);
    expect(approvals.counts).toEqual({
      leave: 2,
      overtime: 0,
      attendanceCorrection: 0,
      shiftSwap: 0,
      businessTrip: 0,
      profileChange: 1,
      employmentLetter: 1,
    });
    assertNoPdplLeak(approvals);

    const approvalsA1 = await runtime.query<Record<string, unknown>>(
      'hr.mcp.pending_approvals',
      { legalEntityId: entityA1 },
      { actor, orgId: orgA },
    );
    expect(approvalsA1.totalPending).toBe(3);
    await expectRefused(
      runtime.query('hr.mcp.pending_approvals', { legalEntityId: entityB1 }, { actor, orgId: orgA }),
      404,
    );

    const lifecycle = await runtime.query<{
      counts: Record<string, number>;
      alerts: Array<{ alias: string; kind: string; dayBucket: string }>;
      truncated: boolean;
      tainted: boolean;
    }>('hr.mcp.lifecycle_alerts', { horizonDays: 30 }, { actor, orgId: orgA });
    expect(lifecycle.tainted).toBe(true);
    expect(lifecycle.truncated).toBe(false);
    expect(lifecycle.counts).toEqual({
      probationEnding: 1,
      contractExpiring: 1,
      overdue: 0,
      d0_7: 1,
      d8_14: 0,
      d15_30: 1,
      d31_90: 0,
    });
    expect(lifecycle.alerts).toEqual([
      { alias: 'E1', kind: 'probation_ending', dayBucket: 'd0_7' },
      { alias: 'E1', kind: 'contract_expiring', dayBucket: 'd15_30' },
    ]);
    assertNoPdplLeak(lifecycle);

    const lifecycle90 = await runtime.query<{
      counts: Record<string, number>;
      alerts: Array<{ alias: string; kind: string; dayBucket: string }>;
    }>('hr.mcp.lifecycle_alerts', { horizonDays: 90 }, { actor, orgId: orgA });
    expect(lifecycle90.counts.contractExpiring).toBe(2);
    expect(lifecycle90.counts.d31_90).toBe(1);
    assertNoPdplLeak(lifecycle90);

    const gaps = await runtime.query<{
      counts: Record<string, number>;
      byMilestone: Array<{ milestone: string; pending: number; overdue: number }>;
      byOwnerRole: Array<{ ownerRole: string; pending: number; overdue: number }>;
      tainted: boolean;
    }>('hr.mcp.journey_gaps', {}, { actor, orgId: orgA });
    expect(gaps.tainted).toBe(true);
    // Excludes sensitive onboarding, pre-exit (ended_on IS NULL), sensitive exit, erased employee, and Org B!
    expect(gaps.counts).toEqual({
      totalPending: 2,
      totalOverdue: 1,
      onboardingPending: 1,
      onboardingOverdue: 1,
      exitPending: 1,
      exitOverdue: 0,
    });
    assertNoPdplLeak(gaps);
  });

  it('serves hr_operations_pulse in Vy Routines for owner/admin system and member_vy contexts while gating members and HR-off', async () => {
    const sysRes = await workerRuntime.query<{
      recordsReadCount: number;
      counts: Record<string, number>;
      privateRead: boolean;
    }>(
      'kernel.vy.routine.domain_read_system',
      { ownerUserId: users.ownerA, domainRead: 'hr_operations_pulse', legalEntityId: null },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(sysRes.privateRead).toBe(true);
    expect(sysRes.counts).toEqual({
      hr_pending_approvals: 4,
      hr_probation_ending_30d: 1,
      hr_contract_expiring_30d: 1,
      hr_journey_gaps_pending: 2,
      hr_journey_gaps_overdue: 1,
    });
    assertNoPdplLeak(sysRes);

    // Non-null legalEntityId exercises uuid[] binding and isolates Branch 1 from Branch 2
    const sysEntityA1 = await workerRuntime.query<{ counts: Record<string, number> }>(
      'kernel.vy.routine.domain_read_system',
      { ownerUserId: users.ownerA, domainRead: 'hr_operations_pulse', legalEntityId: entityA1 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(sysEntityA1.counts.hr_pending_approvals).toBe(3);

    // Plain member receives zero counts (no HR aggregate leak)
    const memberRes = await workerRuntime.query<{ counts: Record<string, number> }>(
      'kernel.vy.routine.domain_read_system',
      { ownerUserId: users.memberA, domainRead: 'hr_operations_pulse', legalEntityId: null },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(memberRes.counts.hr_pending_approvals).toBe(0);
    expect(memberRes.counts.hr_journey_gaps_pending).toBe(0);

    // memberVyRuntime path for owner succeeds through ludy_hr.vy_routine_hr_pulse_counts
    const started = await workerRuntime.execute<{ agentId: string; runId: string; resultId: string; expiresAt: string }>(
      'kernel.member_vy.run.start_daily',
      { userId: users.ownerA, feature: 'vy.routine_run', subjectId: randomUUID() },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    const vyRt = memberVyRuntime(workerRuntime, orgA, { agentId: started.agentId, runId: started.runId });
    const vyRes = await vyRt.query<{ counts: Record<string, number> }>('kernel.vy.routine.domain_read', {
      domainRead: 'hr_operations_pulse',
      legalEntityId: null,
    });
    expect(vyRes.counts.hr_pending_approvals).toBe(4);
    expect(vyRes.counts.hr_journey_gaps_pending).toBe(2);
    assertNoPdplLeak(vyRes);

    // HR module off returns zeros
    await admin((c) =>
      c.query(
        `UPDATE ludy_kernel.tenant SET apps_off = array_append(coalesce(apps_off, ARRAY[]::text[]), 'hr') WHERE org_id = $1`,
        [orgA],
      ),
    );
    try {
      const offRes = await workerRuntime.query<{ counts: Record<string, number> }>(
        'kernel.vy.routine.domain_read_system',
        { ownerUserId: users.ownerA, domainRead: 'hr_operations_pulse', legalEntityId: null },
        { actor: SYSTEM_ACTOR, orgId: orgA },
      );
      expect(offRes.counts.hr_pending_approvals).toBe(0);
      expect(offRes.counts.hr_journey_gaps_pending).toBe(0);
    } finally {
      await admin((c) =>
        c.query(`UPDATE ludy_kernel.tenant SET apps_off = array_remove(apps_off, 'hr') WHERE org_id = $1`, [orgA]),
      );
    }
  });

  it('refuses creating a shared task from a routine run whose plan includes hr_operations_pulse', async () => {
    const routineId = randomUUID();
    const runId = randomUUID();
    const mixedPlan = [
      { stepKey: 'hr_pulse', coworkerKey: 'gm', domainRead: 'hr_operations_pulse', actionKind: 'none' },
      { stepKey: 'proj_check', coworkerKey: 'gm', domainRead: 'projects_today', actionKind: 'review_task' },
    ];
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.vy_routine
           (org_id, id, owner_user_id, legal_entity_id, name, instruction, schedule_kind, timezone, coworker_plan, status, created_by)
         VALUES ($1, $2, $3, NULL, 'Mixed HR Pulse', 'Summarize HR and projects', 'manual', 'Asia/Ho_Chi_Minh', $4::jsonb, 'active', $3)`,
        [orgA, routineId, users.ownerA, JSON.stringify(mixedPlan)],
      );
      await c.query(
        `INSERT INTO ludy_kernel.vy_routine_run
           (org_id, id, routine_id, owner_user_id, trigger_kind, scheduled_for, execution_mode, execution_owner, source_scope, private_read, status)
         VALUES ($1, $2, $3, $4, 'scheduled', now(), 'open_core_deterministic', 'worker', 'org', false, 'running')`,
        [orgA, runId, routineId, users.ownerA],
      );
    });
    await expectRefused(
      workerRuntime.execute(
        'kernel.task.create_from_routine_run',
        { runId, title: 'Shared leak test', description: 'Should be refused' },
        { actor: SYSTEM_ACTOR, orgId: orgA },
      ),
      403,
    );
  });
});
