// SPDX-License-Identifier: AGPL-3.0-only
// Integration tests for bounded PostgreSQL reads in buildProbationContractPack (#14001):
// - readiness.coworkerKey is aligned to 'gm'
// - indefinite non-probation employees with historical rows and issued non-ART20 addendums emit zero alerts
// - 60 draft addendums return exact addendumPendingCount: 60, cap alerts at HR_VY_OPS_ALERTS_MAX (50), and set truncated: true
// - active history after an indefinite reset accurately triggers Art. 20 conversion
// - superseded probation_review is excluded by the SQL NOT EXISTS check
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  HR_VY_OPS_ALERTS_MAX,
  HR_VY_OPS_DISPATCH_COMMAND,
  HR_VY_OPS_READINESS_QUERY,
  vietnamToday,
  zHouseholdS1aGet,
  type HrVyOpsDispatchResult,
  type HrVyOpsReadinessResult,
} from '@ludy/kernel-contract';
import { CredentialVault, DomainError, Runtime, SUBJECT_WRAP_INFO, SubjectVault, defineQuery, parseVaultKey } from '@ludy/kernel-runtime';
import { hrCommands, hrManifest, hrQueries } from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

function addDaysIso(baseIso: string, delta: number): string {
  const [y, m, d] = baseIso.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + delta)).toISOString().slice(0, 10);
}

suite('HR Vy ops bounded probation/contract pack (#14001)', () => {
  const dbName = `ludy_test_hr_vy_bound_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle;
  let appPool: PoolHandle;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1, resetOnRelease: false });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const url = new URL(ADMIN as string);
    url.pathname = `/${dbName}`;
    adminUrl = url.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });

    const shipped = ['kernel', 'hr'] as const;
    rt = new Runtime(createDb(appPool), {
      manifests: [kernelManifest.tables, hrManifest.tables],
      subjectVault: new SubjectVault(
        new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]).deriveKeys(SUBJECT_WRAP_INFO),
      ),
      readAuditKey: randomBytes(32),
    }).register({
      commands: [...buildKernelCommands({ shippedModules: shipped }), ...hrCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped, deployment: shipped, entitlements: async () => ['full'] },
        }),
        ...hrQueries,
      ],
    });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('bounds draft addendums, skips indefinite history, aligns coworkerKey to gm, and keeps Art. 20 accuracy', async () => {
    const db = createDb(appPool);
    const owner = await upsertIdentity(db, {
      issuer: 'hr-vy-bound',
      subject: `owner-${randomUUID()}`,
      email: `owner-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), 'Vy Bounded HR Org');
    const entityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    const vnToday = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
    const empIndef = randomUUID();
    const empArt20 = randomUUID();
    const empAmendedChain = randomUUID();
    const empSupersededReview = randomUUID();

    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $3, 'Indefinite Staff', 'active', $4),
         ($1, $5, $3, 'Art20 Chain Staff', 'active', $4),
         ($1, $6, $3, 'Amended Chain Staff', 'active', $4),
         ($1, $7, $3, 'Superseded Review Staff', 'active', $4)`,
      [orgId, empIndef, entityId, owner, empArt20, empAmendedChain, empSupersededReview],
    );

    // Indefinite employee with multiple historical rows and an issued non-ART20 addendum -> zero alerts.
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, probation_end_on, contract_end_on, created_by)
       VALUES
         ($1, $2, $3, $4, $5, 'fixed_term', 'I', 20000000, NULL, $6, $7),
         ($1, $8, $3, $4, $9, 'indefinite', 'I', 25000000, NULL, NULL, $7),
         ($1, $10, $3, $4, $11, 'none', 'I', 28000000, NULL, NULL, $7)`,
      [
        orgId,
        randomUUID(), entityId, empIndef, addDaysIso(vnToday, -800), addDaysIso(vnToday, -450), owner,
        randomUUID(), addDaysIso(vnToday, -440),
        randomUUID(), addDaysIso(vnToday, -100),
      ],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.contract_addendum
         (org_id, id, legal_entity_id, employee_id, addendum_number, effective_on, change_summary, status, issued_at, created_by)
       VALUES ($1, $2, $3, $4, 'PAY-2026-01', $5, 'Wage update', 'issued', now(), $6)`,
      [orgId, randomUUID(), entityId, empIndef, addDaysIso(vnToday, -100), owner],
    );

    // Employee with an old indefinite reset followed by 2 consecutive fixed-term contracts -> triggers Art. 20.
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, fixed_term_sequence, probation_end_on, contract_end_on, created_by)
       VALUES
         ($1, $2, $3, $4, $5, 'indefinite', 'I', 20000000, NULL, NULL, NULL, $6),
         ($1, $7, $3, $4, $8, 'fixed_term', 'I', 22000000, 1, NULL, $9, $6),
         ($1, $10, $3, $4, $11, 'fixed_term', 'I', 24000000, 2, NULL, $12, $6)`,
      [
        orgId,
        randomUUID(), entityId, empArt20, addDaysIso(vnToday, -900), owner,
        randomUUID(), addDaysIso(vnToday, -700), addDaysIso(vnToday, -340),
        randomUUID(), addDaysIso(vnToday, -339), addDaysIso(vnToday, -10),
      ],
    );

    // Employee with fixed_term #1 (no sequence) followed by fixed_term #2 + 26 mid-term wage
    // amendments sharing the same contract_end_on -> SQL DISTINCT ON collapses amendments so
    // fixed_term #1 stays in window and Art. 20 conversion is still triggered.
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, probation_end_on, contract_end_on, created_by)
       VALUES ($1, $2, $3, $4, $5, 'fixed_term', 'I', 20000000, NULL, $6, $7)`,
      [orgId, randomUUID(), entityId, empAmendedChain, addDaysIso(vnToday, -750), addDaysIso(vnToday, -390), owner],
    );
    const amendedEnd = addDaysIso(vnToday, -5);
    for (let i = 0; i < 27; i += 1) {
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employment
           (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, probation_end_on, contract_end_on, created_by)
         VALUES ($1, $2, $3, $4, $5, 'fixed_term', 'I', $6, NULL, $7, $8)`,
        [
          orgId,
          randomUUID(),
          entityId,
          empAmendedChain,
          addDaysIso(vnToday, -389 + i * 10),
          21000000 + i * 100000,
          amendedEnd,
          owner,
        ],
      );
    }

    // Employee with an older terminate probation review superseded by a non-probation conversion before a new fixed-term contract.
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, probation_end_on, contract_end_on, created_by)
       VALUES
         ($1, $2, $3, $4, $5, 'none', 'I', 18000000, $6, NULL, $7),
         ($1, $8, $3, $4, $9, 'fixed_term', 'I', 20000000, NULL, $10, $7)`,
      [
        orgId,
        randomUUID(), entityId, empSupersededReview, addDaysIso(vnToday, -200), addDaysIso(vnToday, -140), owner,
        randomUUID(), addDaysIso(vnToday, -100), addDaysIso(vnToday, 15),
      ],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.probation_review
         (org_id, id, legal_entity_id, employee_id, period_start, period_end, probation_end_on, decision, decided_at, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $6, 'terminate', $7::timestamptz, $8)`,
      [
        orgId,
        randomUUID(),
        entityId,
        empSupersededReview,
        addDaysIso(vnToday, -200),
        addDaysIso(vnToday, -140),
        `${addDaysIso(vnToday, -140)}T00:00:00Z`,
        owner,
      ],
    );

    // 60 draft addendums within 30 days (offsets -5..24, 2 per day) -> exact count 60, alerts capped at 50, truncated true.
    // Plus 1 far-future addendum (+180 days) that must be excluded on both 7-day and 30-day horizons (#14076).
    for (let i = 0; i < 60; i += 1) {
      await adminPool.query(
        `INSERT INTO ludy_hr.contract_addendum
           (org_id, id, legal_entity_id, employee_id, addendum_number, effective_on, change_summary, status, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, 'Pending addendum', 'draft', $7)`,
        [
          orgId,
          randomUUID(),
          entityId,
          empIndef,
          `DRAFT-${String(i + 1).padStart(3, '0')}`,
          addDaysIso(vnToday, (i % 30) - 5),
          owner,
        ],
      );
    }
    await adminPool.query(
      `INSERT INTO ludy_hr.contract_addendum
         (org_id, id, legal_entity_id, employee_id, addendum_number, effective_on, change_summary, status, created_by)
       VALUES ($1, $2, $3, $4, 'DRAFT-FAR-180', $5, 'Far-future addendum', 'draft', $6)`,
      [orgId, randomUUID(), entityId, empIndef, addDaysIso(vnToday, 180), owner],
    );

    const readiness = await rt.query<HrVyOpsReadinessResult>(
      HR_VY_OPS_READINESS_QUERY,
      {},
      { actor: asUser(owner), orgId },
    );
    expect(readiness.coworkerKey).toBe('gm');

    const replayKey = `hr-vy-replay-${randomUUID().slice(0, 12)}`;
    const result = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'probation_contract_renewal_pack', horizonDays: 30, stageTasks: true, taintedAiInput: true },
      { actor: asUser(owner), orgId, idempotencyKey: replayKey },
    );
    const replayed = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'probation_contract_renewal_pack', horizonDays: 30, stageTasks: true, taintedAiInput: true },
      { actor: asUser(owner), orgId, idempotencyKey: replayKey },
    );
    expect(replayed.stagedTaskIds).toEqual(result.stagedTaskIds);
    expect(result.stagedTaskIds).toHaveLength(1);
    const taskCount = (
      await adminPool.query<{ cnt: number }>(
        `SELECT pg_catalog.count(*)::int AS cnt FROM ludy_kernel.task WHERE org_id = $1`,
        [orgId],
      )
    ).rows[0]!.cnt;
    expect(taskCount).toBe(1);

    expect(result.pack.kind).toBe('probation_contract_renewal_pack');
    if (result.pack.kind === 'probation_contract_renewal_pack') {
      expect(result.pack.counts.addendumPendingCount).toBe(60);
      // empArt20 + empAmendedChain both expired and require Art. 20 conversion.
      expect(result.pack.counts.contractExpiredCount).toBe(2);
      expect(result.pack.counts.art20MustConvertCount).toBe(2);
      // empSupersededReview is NOT suppressed because its old terminate review was superseded by the non-probation row.
      expect(result.pack.counts.contractExpiringCount).toBe(1);
      expect(result.pack.alerts.length).toBe(HR_VY_OPS_ALERTS_MAX);
      expect(result.pack.truncated).toBe(true);
    }

    // Requesting a 7-day horizon excludes addendums effective beyond 7 days (including +180 days) (#14076).
    const sevenDayResult = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'probation_contract_renewal_pack', horizonDays: 7, stageTasks: false },
      { actor: asUser(owner), orgId, idempotencyKey: `hr-vy-7d-${randomUUID().slice(0, 12)}` },
    );
    expect(sevenDayResult.pack.kind).toBe('probation_contract_renewal_pack');
    if (sevenDayResult.pack.kind === 'probation_contract_renewal_pack') {
      // Offsets -5..7 inclusive (13 values * 2 = 26); offsets 8..24 and +180 are excluded.
      expect(sevenDayResult.pack.counts.addendumPendingCount).toBe(26);
      expect(sevenDayResult.pack.counts.contractExpiredCount).toBe(2);
      expect(sevenDayResult.pack.counts.contractExpiringCount).toBe(0);
      const addendumAlerts = sevenDayResult.pack.alerts.filter((a) => a.kind === 'addendum_pending');
      expect(addendumAlerts).toHaveLength(26);
      expect(addendumAlerts.every((a) => a.dayBucket === 'overdue' || a.dayBucket === 'd0_7')).toBe(true);
      expect(sevenDayResult.pack.truncated).toBe(false);
    }
  });

  it('returns PDPL-safe aggregate bhxh_gl_reconcile_pack counts without unsealing insurance numbers (#14019)', async () => {
    const db = createDb(appPool);
    const owner = await upsertIdentity(db, {
      issuer: 'hr-vy-bhxh',
      subject: `owner-${randomUUID()}`,
      email: `owner-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });
    const member = await upsertIdentity(db, {
      issuer: 'hr-vy-bhxh',
      subject: `member-${randomUUID()}`,
      email: `member-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), 'Vy BHXH GL Org');
    const entityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
      [orgId, member],
    );

    const vnToday = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
    const vnMonth = vnToday.slice(0, 7);
    const empWithIns = randomUUID();
    const empMissingIns = randomUUID();
    const empErased = randomUUID();
    const sealedInsValue = ['ludy', 's1', empWithIns, 'c2VjcmV0X2luc3VyYW5jZV9ub18xNDAxOQ'].join(':');
    const privateNameWithIns = 'Nguyen Van Bao Hiem 14019';
    const privateNameMissing = 'Le Thi Thieu Ma 14019';

    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee
         (org_id, id, legal_entity_id, display_name, status, ended_on, erased_at, insurance_number_sealed, created_by)
       VALUES
         ($1, $2, $3, $4, 'active', NULL, NULL, $5, $6),
         ($1, $7, $3, $8, 'active', NULL, NULL, NULL, $6),
         ($1, $9, $3, 'Erased Staff 14019', 'ended', '2015-01-01'::date, now(), NULL, $6)`,
      [orgId, empWithIns, entityId, privateNameWithIns, sealedInsValue, owner, empMissingIns, privateNameMissing, empErased],
    );

    const runId = randomUUID();
    const empId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, created_by)
       VALUES ($1, $2, $3, $4, $5, 'indefinite', 'I', 20000000, $6)`,
      [orgId, empId, entityId, empWithIns, `${vnMonth}-01`, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_run (org_id, id, legal_entity_id, month, status, working_days)
       VALUES ($1, $2, $3, $4, 'draft', 22)`,
      [orgId, runId, entityId, vnMonth],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_line
         (org_id, id, legal_entity_id, run_id, employee_id, employment_id, kind, status,
          gross, employee_insurance, employer_insurance, union_fee, taxable_income, pit, net, employer_cost)
       VALUES
         ($1, $2, $3, $4, $5, $6, 'pay', 'calculated',
          20000000, 2100000, 4300000, 400000, 17900000, 350000, 17550000, 24700000)`,
      [orgId, randomUUID(), entityId, runId, empWithIns, empId],
    );
    await adminPool.query(
      `UPDATE ludy_hr.payroll_run
       SET status = 'approved', approved_by = $3, approved_at = now(), approval = '{}'::jsonb
       WHERE org_id = $1 AND id = $2`,
      [orgId, runId, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.bhxh_c12_reconcile
         (org_id, id, legal_entity_id, period_month, payroll_run_id, file_sha256,
          total_c12_rows, matched_count, base_mismatch_count, missing_on_ludy_count, missing_on_c12_count,
          c12_total_wage, c12_total_employee_contrib, c12_total_employer_contrib, status, confirmed_at)
       VALUES
         ($1, $2, $3, $4, $5, pg_catalog.repeat('a', 64),
          2, 0, 1, 0, 1,
          20000000, 2200000, 4400000, 'confirmed', now())`,
      [orgId, randomUUID(), entityId, vnMonth, runId],
    );

    // Non-admin member stays blocked with 403.
    await expect(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'bhxh_gl_reconcile_pack', month: vnMonth },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const result = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'bhxh_gl_reconcile_pack', month: vnMonth, stageTasks: true },
      { actor: asUser(owner), orgId, idempotencyKey: `hr-vy-bhxh-${randomUUID().slice(0, 12)}` },
    );

    expect(result.kind).toBe('bhxh_gl_reconcile_pack');
    expect(result.requiresHumanApproval).toBe(true);
    expect(result.autoApproved).toBe(0);
    expect(result.autoTerminated).toBe(0);
    expect(result.outboundSendsCreated).toBe(0);
    expect(result.stagedTaskIds).toHaveLength(1);

    if (result.pack.kind === 'bhxh_gl_reconcile_pack') {
      expect(result.pack.month).toBe(vnMonth);
      expect(result.pack.frozenRunCount).toBe(1);
      expect(result.pack.glAvailable).toBe(false);
      expect(result.pack.tk1ts).toEqual({
        activeEmployeeCount: 2,
        withInsuranceCount: 1,
        missingInsuranceCount: 1,
        erasedCount: 1,
      });
      expect(result.pack.c12).toMatchObject({
        imported: true,
        status: 'confirmed',
        missingCount: 1,
        extraCount: 0,
        diffCount: 1,
        c12Total: '6600000',
        payrollBhxhTotal: '6400000',
        diffTotal: '200000',
      });
      expect(result.pack.pitTieOut.status).toBe('unposted');
      expect(result.pack.funds.some((f) => f.fund === 'social' && f.status === 'unposted')).toBe(true);
      expect(result.pack.accounts.some((a) => a.accountCode === '334' && a.status === 'unposted')).toBe(true);
    }

    // glAvailable is false (finance not installed), so GL/fund/PIT statuses must NOT inflate draftTasks
    // or claim accounts are unposted in the summary; only C12 (missing 1 + diff 1 = 2) and TK1-TS (1) appear.
    expect(result.summaryVi).toContain('chưa có sổ cái GL');
    expect(result.summaryEn).toContain('GL unavailable');
    expect(result.draftTasks).toMatchObject([
      { key: 'bhxh.reconcile', priority: 'high', count: 2 },
      { key: 'bhxh.tk1ts', priority: 'medium', count: 1 },
    ]);

    const serialized = JSON.stringify(result);
    for (const secret of [
      sealedInsValue,
      privateNameWithIns,
      privateNameMissing,
      empWithIns,
      empMissingIns,
      empErased,
      runId,
    ]) {
      expect(serialized).not.toContain(secret);
    }

    // Staged org-visible task remains strictly generic with zero amounts/counts/PII.
    const stagedTask = (
      await adminPool.query<{ title: string; description: string | null }>(
        `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 AND id = $2`,
        [orgId, result.stagedTaskIds[0]!],
      )
    ).rows[0]!;
    expect(stagedTask.title).not.toMatch(/\d/);
    expect(stagedTask.description ?? '').not.toMatch(/\d/);
    expect(JSON.stringify(stagedTask)).not.toContain(sealedInsValue);
    expect(JSON.stringify(stagedTask)).not.toContain(privateNameWithIns);
  });

  it('returns PDPL-safe payroll_variance_review_pack deltas with single-person dept suppression (#14062)', async () => {
    const db = createDb(appPool);
    const owner = await upsertIdentity(db, {
      issuer: 'hr-vy-var',
      subject: `owner-${randomUUID()}`,
      email: `owner-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });
    const member = await upsertIdentity(db, {
      issuer: 'hr-vy-var',
      subject: `member-${randomUUID()}`,
      email: `member-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });
    const ownerB = await upsertIdentity(db, {
      issuer: 'hr-vy-var',
      subject: `owner-b-${randomUUID()}`,
      email: `owner-b-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), 'Vy Variance Org A');
    const { orgId: orgB } = await createOrg(rt, asUser(ownerB), 'Vy Variance Org B');
    const entityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;
    const entityB = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [orgB],
      )
    ).rows[0]!.id;
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
      [orgId, member],
    );

    const deptMultiId = randomUUID();
    const deptSingleId = randomUUID();
    const deptLeaverId = randomUUID();
    const deptMultiName = 'Secret Engineering 14062';
    const deptSingleName = 'Solo Executive 14062';
    const deptLeaverName = 'Operations Leaver 14062';
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES
         ($1, $2, $3, $4, 'ENG', 'production', $5),
         ($1, $6, $3, $7, 'EXEC', 'admin', $5),
         ($1, $8, $3, $9, 'OPS', 'admin', $5)`,
      [
        orgId,
        deptMultiId, entityId, deptMultiName, owner,
        deptSingleId, deptSingleName,
        deptLeaverId, deptLeaverName,
      ],
    );

    const empM1 = randomUUID();
    const empM2 = randomUUID();
    const empSolo = randomUUID();
    const empL1 = randomUUID();
    const empL2 = randomUUID();
    const empL3 = randomUUID();
    const nameM1 = 'Nguyen Van Multi One 14062';
    const nameM2 = 'Tran Thi Multi Two 14062';
    const nameSolo = 'Pham Solo Secret 14062';
    const nameL3 = 'Le Van Leaver 14062';
    const sealedSolo = ['ludy', 's1', empSolo, 'c2VjcmV0X2NjY2RfMTQwNjI'].join(':');

    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee
         (org_id, id, legal_entity_id, department_id, display_name, status, ended_on, insurance_number_sealed, created_by)
       VALUES
         ($1, $2, $3, $4, $5, 'active', NULL, NULL, $6),
         ($1, $7, $3, $4, $8, 'active', NULL, NULL, $6),
         ($1, $9, $3, $10, $11, 'active', NULL, $12, $6),
         ($1, $13, $3, $14, 'Ops Keep 1', 'active', NULL, NULL, $6),
         ($1, $15, $3, $14, 'Ops Keep 2', 'active', NULL, NULL, $6),
         ($1, $16, $3, $14, $17, 'ended', '2026-10-31'::date, NULL, $6)`,
      [
        orgId, empM1, entityId, deptMultiId, nameM1, owner,
        empM2, nameM2,
        empSolo, deptSingleId, nameSolo, sealedSolo,
        empL1, deptLeaverId,
        empL2,
        empL3, nameL3,
      ],
    );

    const termM1 = randomUUID();
    const termM2 = randomUUID();
    const termSolo = randomUUID();
    const termL1 = randomUUID();
    const termL2 = randomUUID();
    const termL3 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', 20000000, $5),
         ($1, $6, $3, $7, '2026-01-01'::date, 'indefinite', 'I', 15000000, $5),
         ($1, $8, $3, $9, '2026-01-01'::date, 'indefinite', 'I', 70000000, $5),
         ($1, $10, $3, $11, '2026-01-01'::date, 'indefinite', 'I', 12000000, $5),
         ($1, $12, $3, $13, '2026-01-01'::date, 'indefinite', 'I', 12000000, $5),
         ($1, $14, $3, $15, '2026-01-01'::date, 'indefinite', 'I', 31000000, $5)`,
      [
        orgId, termM1, entityId, empM1, owner,
        termM2, empM2,
        termSolo, empSolo,
        termL1, empL1,
        termL2, empL2,
        termL3, empL3,
      ],
    );

    const prevMonth = '2026-10';
    const currMonth = '2026-11';
    const emptyMonth = '2026-08';
    const prevRunId = randomUUID();
    const currRunId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_run (org_id, id, legal_entity_id, month, status, working_days)
       VALUES
         ($1, $2, $3, $4, 'draft', 22),
         ($1, $5, $3, $6, 'draft', 22)`,
      [orgId, prevRunId, entityId, prevMonth, currRunId, currMonth],
    );

    // Baseline month (2026-10):
    // - Dept Multi (2->2, 2 movers): empM1 net 17000000, empM2 net 13000000 -> total 30000000
    // - Dept Single (1->1, 1 mover): empSolo net 64000000
    // - Dept Leaver (3->2, 1 leaver): empL1 10000000, empL2 10000000, empL3 28000000 -> total 48000000
    // Current month (2026-11):
    // - Dept Multi: empM1 net 22000000 (+5000000, net_jump_over_20pct), empM2 net 14000000 (+1000000) -> delta +6000000
    //   (exposed; mover deltaPercent nulled because moverCount === 2 <= 2 prevents 2x2 salary solving!)
    // - Dept Single: empSolo net 78000000 (+14000000 -> MUST be suppressed)
    // - Dept Leaver: empL1 10000000, empL2 10000000 (unchanged), empL3 left (-28000000 -> sole mover MUST be suppressed!)
    // Total net delta = +6000000 + 14000000 - 28000000 = -8000000
    // Because 2 departments are suppressed, totals - D1 cannot recover either D2 or D3!
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_line
         (org_id, id, legal_entity_id, run_id, employee_id, employment_id, kind, status,
          gross, employee_insurance, employer_insurance, union_fee, taxable_income, pit, net, employer_cost)
       VALUES
         ($1, $2, $3, $4, $5, $6, 'pay', 'calculated', 20000000, 2100000, 4300000, 400000, 17900000, 900000, 17000000, 24700000),
         ($1, $7, $3, $4, $8, $9, 'pay', 'calculated', 15000000, 1575000, 3225000, 300000, 13425000, 425000, 13000000, 18525000),
         ($1, $10, $3, $4, $11, $12, 'pay', 'calculated', 70000000, 2100000, 4300000, 400000, 67900000, 3900000, 64000000, 74700000),
         ($1, $13, $3, $4, $14, $15, 'pay', 'calculated', 12000000, 1260000, 2580000, 240000, 10740000, 740000, 10000000, 14820000),
         ($1, $16, $3, $4, $17, $18, 'pay', 'calculated', 12000000, 1260000, 2580000, 240000, 10740000, 740000, 10000000, 14820000),
         ($1, $19, $3, $4, $20, $21, 'pay', 'calculated', 31000000, 2100000, 4300000, 400000, 28900000, 900000, 28000000, 35700000),
         ($1, $22, $3, $23, $5, $6, 'pay', 'calculated', 25000000, 2100000, 4300000, 400000, 22900000, 900000, 22000000, 29700000),
         ($1, $24, $3, $23, $8, $9, 'pay', 'calculated', 16000000, 1575000, 3225000, 300000, 14425000, 425000, 14000000, 19525000),
         ($1, $25, $3, $23, $11, $12, 'pay', 'calculated', 85000000, 2100000, 4300000, 400000, 82900000, 4900000, 78000000, 89700000),
         ($1, $26, $3, $23, $14, $15, 'pay', 'calculated', 12000000, 1260000, 2580000, 240000, 10740000, 740000, 10000000, 14820000),
         ($1, $27, $3, $23, $17, $18, 'pay', 'calculated', 12000000, 1260000, 2580000, 240000, 10740000, 740000, 10000000, 14820000)`,
      [
        orgId,
        randomUUID(), entityId, prevRunId, empM1, termM1,
        randomUUID(), empM2, termM2,
        randomUUID(), empSolo, termSolo,
        randomUUID(), empL1, termL1,
        randomUUID(), empL2, termL2,
        randomUUID(), empL3, termL3,
        randomUUID(), currRunId,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
      ],
    );
    // Freeze baseline run AFTER inserting lines (frozen_row trigger rejects inserts into approved runs).
    await adminPool.query(
      `UPDATE ludy_hr.payroll_run
       SET status = 'approved', approved_by = $3, approved_at = now(), approval = '{}'::jsonb
       WHERE org_id = $1 AND id = $2`,
      [orgId, prevRunId, owner],
    );

    // Non-admin member -> 403 FORBIDDEN; cross-org entity -> 404 HR_LEGAL_ENTITY_NOT_FOUND.
    await expect(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'payroll_variance_review_pack', month: currMonth },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'payroll_variance_review_pack', month: currMonth, legalEntityId: entityB },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'HR_LEGAL_ENTITY_NOT_FOUND', status: 404 });

    // Month without run degrades cleanly with hasRun: false and zero staged tasks.
    const emptyRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_variance_review_pack', month: emptyMonth, stageTasks: true },
      { actor: asUser(owner), orgId, idempotencyKey: `hr-vy-var-empty-${randomUUID().slice(0, 10)}` },
    );
    expect(emptyRes.pack.kind).toBe('payroll_variance_review_pack');
    if (emptyRes.pack.kind === 'payroll_variance_review_pack') {
      expect(emptyRes.pack.hasRun).toBe(false);
    }
    expect(emptyRes.stagedTaskIds).toHaveLength(0);

    // First payroll run with no baseline reports zero fabricated variance deltas or movers.
    const baselineOnlyRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_variance_review_pack', month: prevMonth },
      { actor: asUser(owner), orgId, idempotencyKey: `hr-vy-var-base-${randomUUID().slice(0, 10)}` },
    );
    expect(baselineOnlyRes.pack.kind).toBe('payroll_variance_review_pack');
    if (baselineOnlyRes.pack.kind === 'payroll_variance_review_pack') {
      expect(baselineOnlyRes.pack.hasRun).toBe(true);
      expect(baselineOnlyRes.pack.hasBaseline).toBe(false);
      expect(baselineOnlyRes.pack.totals.net.deltaAmount).toBeNull();
      expect(baselineOnlyRes.pack.departments.every((d) => d.deltaNet === null)).toBe(true);
      expect(baselineOnlyRes.pack.movers).toEqual([]);
      expect(baselineOnlyRes.pack.suppressedMoverCount).toBe(0);
    }

    // Month with run returns accurate decimal-string deltas, suppresses solo dept & 3->2 sole-leaver dept,
    // nulls mover deltaPercent for moverCount <= 2, and leaks zero PII.
    const result = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_variance_review_pack', month: currMonth, stageTasks: true },
      { actor: asUser(owner), orgId, idempotencyKey: `hr-vy-var-run-${randomUUID().slice(0, 10)}` },
    );

    expect(result.kind).toBe('payroll_variance_review_pack');
    expect(result.requiresHumanApproval).toBe(true);
    expect(result.autoApproved).toBe(0);
    expect(result.autoTerminated).toBe(0);
    expect(result.outboundSendsCreated).toBe(0);
    expect(result.stagedTaskIds).toHaveLength(1);

    if (result.pack.kind === 'payroll_variance_review_pack') {
      expect(result.pack.hasRun).toBe(true);
      expect(result.pack.hasBaseline).toBe(true);
      expect(result.pack.baselineMonth).toBe(prevMonth);
      expect(result.pack.totalsSuppressed).toBe(false);
      // Total net delta = +6000000 + 14000000 - 28000000 = -8000000
      expect(result.pack.totals.net.deltaAmount).toBe('-8000000');
      expect(result.pack.totals.employeeInsurance).toEqual({
        current: null,
        baseline: null,
        deltaAmount: null,
        deltaPercent: null,
      });
      expect(result.pack.totals.pit).toEqual({
        current: null,
        baseline: null,
        deltaAmount: null,
        deltaPercent: null,
      });
      expect(result.pack.headcount).toMatchObject({ current: 5, baseline: 6, joiners: 0, leavers: 1, unchanged: 2 });
      // Both Dept Single (1->1) and Dept Leaver (3->2, sole mover) are suppressed.
      expect(result.pack.suppressedDepartmentCount).toBe(2);
      expect(result.pack.suppressedMoverCount).toBe(2);

      const multiDept = result.pack.departments.find((d) => !d.suppressed)!;
      const suppressedDepts = result.pack.departments.filter((d) => d.suppressed);
      expect(multiDept.alias).toBe('D1');
      expect(multiDept.headcountCurrent).toBe(2);
      expect(multiDept.deltaNet).toBe('6000000');
      expect(suppressedDepts).toHaveLength(2);
      expect(suppressedDepts.every((d) => d.deltaNet === null && d.deltaPercent === null)).toBe(true);

      // Movers contain ONLY the 2 Dept Multi movers (E1, E2) with no salary fields and deltaPercent: null.
      expect(result.pack.movers).toHaveLength(2);
      expect(result.pack.movers.map((m) => m.alias)).toEqual(['E1', 'E2']);
      expect(result.pack.movers.every((m) => m.departmentAlias === multiDept.alias)).toBe(true);
      expect(result.pack.movers.every((m) => m.deltaPercent === null)).toBe(true);
      expect(result.pack.movers[0]!.reasons).toContain('net_jump_over_20pct');
      for (const m of result.pack.movers) {
        expect(Object.keys(m).sort()).toEqual([
          'alias',
          'deltaPercent',
          'departmentAlias',
          'reasons',
        ]);
      }
    }

    const serialized = JSON.stringify(result);
    for (const secret of [
      deptMultiName,
      deptSingleName,
      deptLeaverName,
      nameM1,
      nameM2,
      nameSolo,
      nameL3,
      sealedSolo,
      empM1,
      empM2,
      empSolo,
      empL1,
      empL2,
      empL3,
      deptMultiId,
      deptSingleId,
      deptLeaverId,
      prevRunId,
      currRunId,
      '64000000',
      '78000000',
      '14000000',
      '70000000',
      '85000000',
      '28000000',
      '31000000',
      '22000000',
      '17000000',
    ]) {
      expect(serialized, `leaked secret ${secret}`).not.toContain(secret);
    }

    // Staged task remains generic zero-count admin-only reminder.
    const stagedTask = (
      await adminPool.query<{ title: string; description: string | null }>(
        `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 AND id = $2`,
        [orgId, result.stagedTaskIds[0]!],
      )
    ).rows[0]!;
    expect(stagedTask.title).not.toMatch(/\d/);
    expect(stagedTask.description ?? '').not.toMatch(/\d/);

    // Verify payroll run remains draft (zero posting or approval side effects).
    const runStatus = (
      await adminPool.query<{ status: string }>(
        `SELECT status FROM ludy_hr.payroll_run WHERE org_id = $1 AND id = $2`,
        [orgId, currRunId],
      )
    ).rows[0]!.status;
    expect(runStatus).toBe('draft');
  });

  it('suppresses totals when only one suppressed employee changed and ignores zero-delta probation_end (#14062)', async () => {
    const db = createDb(appPool);
    const owner = await upsertIdentity(db, {
      issuer: 'hr-vy-var-edge',
      subject: `owner-${randomUUID()}`,
      email: `owner-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), 'Vy Variance Edge Org');
    const entityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    const deptSoloId = randomUUID();
    const deptProbJoinId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES
         ($1, $2, $3, 'Unchanged Solo 14062', 'SOLO', 'admin', $4),
         ($1, $5, $3, 'Joiner And Probation 14062', 'JPROB', 'production', $4)`,
      [orgId, deptSoloId, entityId, owner, deptProbJoinId],
    );

    const empSolo = randomUUID();
    const empProb = randomUUID();
    const empKeep = randomUUID();
    const empJoin = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee
         (org_id, id, legal_entity_id, department_id, display_name, status, ended_on, created_by)
       VALUES
         ($1, $2, $3, $4, 'Solo Flat', 'active', NULL, $5),
         ($1, $6, $3, $7, 'Probation Flat', 'active', NULL, $5),
         ($1, $8, $3, $7, 'Keep Flat', 'active', NULL, $5),
         ($1, $9, $3, $7, 'New Joiner Secret', 'active', NULL, $5)`,
      [orgId, empSolo, entityId, deptSoloId, owner, empProb, deptProbJoinId, empKeep, empJoin],
    );

    const termSolo = randomUUID();
    const termProb = randomUUID();
    const termKeep = randomUUID();
    const termJoin = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, probation_end_on, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', 20000000, NULL, $5),
         ($1, $6, $3, $7, '2026-09-15'::date, 'fixed_term', 'I', 15000000, '2026-11-15'::date, $5),
         ($1, $8, $3, $9, '2026-01-01'::date, 'indefinite', 'I', 15000000, NULL, $5),
         ($1, $10, $3, $11, '2026-11-01'::date, 'indefinite', 'I', 33000000, NULL, $5)`,
      [orgId, termSolo, entityId, empSolo, owner, termProb, empProb, termKeep, empKeep, termJoin, empJoin],
    );

    const prevRunId = randomUUID();
    const currRunId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_run (org_id, id, legal_entity_id, month, status, working_days)
       VALUES
         ($1, $2, $3, '2026-10', 'draft', 22),
         ($1, $4, $3, '2026-11', 'draft', 22)`,
      [orgId, prevRunId, entityId, currRunId],
    );

    // Dept Solo (1->1): flat 17000000 -> 0 money delta (still suppressed for headcount = 1).
    // Dept Joiner+Probation (2->3): empProb has probation_end reason in 2026-11 with ZERO money delta,
    // empKeep has an employer-cost-only change (+500000 employer_insurance, ZERO net delta),
    // empJoin is the ONLY employee with non-zero net delta (30000000).
    // Both departments are suppressed (count = 2), deptProbJoin MUST stay suppressed because
    // nonZeroNetDeltaCount === 1, and totals.net.deltaAmount MUST be null (single net contributor)!
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_line
         (org_id, id, legal_entity_id, run_id, employee_id, employment_id, kind, status,
          gross, employee_insurance, employer_insurance, union_fee, taxable_income, pit, net, employer_cost)
       VALUES
         ($1, $2, $3, $4, $5, $6, 'pay', 'calculated', 20000000, 2100000, 4300000, 400000, 17900000, 900000, 17000000, 24700000),
         ($1, $7, $3, $4, $8, $9, 'pay', 'calculated', 15000000, 1575000, 3225000, 300000, 13425000, 425000, 13000000, 18525000),
         ($1, $10, $3, $4, $11, $12, 'pay', 'calculated', 15000000, 1575000, 3225000, 300000, 13425000, 425000, 13000000, 18525000),
         ($1, $13, $3, $14, $5, $6, 'pay', 'calculated', 20000000, 2100000, 4300000, 400000, 17900000, 900000, 17000000, 24700000),
         ($1, $15, $3, $14, $8, $9, 'pay', 'calculated', 15000000, 1575000, 3225000, 300000, 13425000, 425000, 13000000, 18525000),
         ($1, $16, $3, $14, $11, $12, 'pay', 'calculated', 15000000, 1575000, 3725000, 300000, 13425000, 425000, 13000000, 19025000),
         ($1, $17, $3, $14, $18, $19, 'pay', 'calculated', 33000000, 2100000, 4300000, 400000, 30900000, 900000, 30000000, 37700000)`,
      [
        orgId,
        randomUUID(), entityId, prevRunId, empSolo, termSolo,
        randomUUID(), empProb, termProb,
        randomUUID(), empKeep, termKeep,
        randomUUID(), currRunId,
        randomUUID(),
        randomUUID(),
        randomUUID(), empJoin, termJoin,
      ],
    );
    await adminPool.query(
      `UPDATE ludy_hr.payroll_run
       SET status = 'approved', approved_by = $3, approved_at = now(), approval = '{}'::jsonb
       WHERE org_id = $1 AND id = $2`,
      [orgId, prevRunId, owner],
    );

    const res = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_variance_review_pack', month: '2026-11' },
      { actor: asUser(owner), orgId, idempotencyKey: `hr-vy-var-edge-${randomUUID().slice(0, 10)}` },
    );

    expect(res.pack.kind).toBe('payroll_variance_review_pack');
    if (res.pack.kind === 'payroll_variance_review_pack') {
      expect(res.pack.suppressedDepartmentCount).toBe(2);
      expect(res.pack.departments.every((d) => d.suppressed && d.deltaNet === null)).toBe(true);
      expect(res.pack.totalsSuppressed).toBe(false);
      // Net and gross each have only 1 changing contributor (empJoin), so all four fields are nulled
      // (preventing current - baseline reconstruction).
      expect(res.pack.totals.net).toEqual({
        current: null,
        baseline: null,
        deltaAmount: null,
        deltaPercent: null,
      });
      expect(res.pack.totals.gross).toEqual({
        current: null,
        baseline: null,
        deltaAmount: null,
        deltaPercent: null,
      });
      // Employer cost has 2 changing contributors (empKeep +500000, empJoin +37700000).
      expect(res.pack.totals.employerCost.deltaAmount).toBe('38200000');
      expect(res.pack.movers).toEqual([]);
    }
    expect(res.summaryVi).toContain('PDPL');
    expect(res.summaryVi).not.toContain('quy mô 1 nhân sự');
    expect(res.summaryEn).toContain('PDPL');
    expect(res.summaryEn).not.toContain('single-headcount');
    expect(JSON.stringify(res)).not.toContain('30000000');
    expect(JSON.stringify(res)).not.toContain('33000000');
    expect(JSON.stringify(res)).not.toContain('37700000');
  });

  it('suppresses a 2->2 department when one employee has a refused baseline line (#14062)', async () => {
    const db = createDb(appPool);
    const owner = await upsertIdentity(db, {
      issuer: 'hr-vy-var-refused',
      subject: `owner-${randomUUID()}`,
      email: `owner-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), 'Vy Variance Refused Org');
    const entityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    const deptId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES ($1, $2, $3, 'Refused Baseline Dept 14062', 'REF', 'admin', $4)`,
      [orgId, deptId, entityId, owner],
    );

    const empA = randomUUID();
    const empB = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee
         (org_id, id, legal_entity_id, department_id, display_name, status, ended_on, created_by)
       VALUES
         ($1, $2, $3, $4, 'Refused Baseline Emp', 'active', NULL, $5),
         ($1, $6, $3, $4, 'Paid Both Emp', 'active', NULL, $5)`,
      [orgId, empA, entityId, deptId, owner, empB],
    );

    const termA = randomUUID();
    const termB = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', 12000000, $5),
         ($1, $6, $3, $7, '2026-01-01'::date, 'indefinite', 'I', 23000000, $5)`,
      [orgId, termA, entityId, empA, owner, termB, empB],
    );

    const prevRunId = randomUUID();
    const currRunId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_run (org_id, id, legal_entity_id, month, status, working_days)
       VALUES
         ($1, $2, $3, '2026-10', 'draft', 22),
         ($1, $4, $3, '2026-11', 'draft', 22)`,
      [orgId, prevRunId, entityId, currRunId],
    );

    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_line
         (org_id, id, legal_entity_id, run_id, employee_id, employment_id, kind, status, refusal,
          gross, employee_insurance, employer_insurance, union_fee, taxable_income, pit, net, employer_cost)
       VALUES
         ($1, $2, $3, $4, $5, $6, 'pay', 'refused', 'missing rate', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
         ($1, $7, $3, $4, $8, $9, 'pay', 'calculated', NULL, 23000000, 2100000, 4300000, 400000, 20900000, 900000, 20000000, 27700000),
         ($1, $10, $3, $11, $5, $6, 'pay', 'calculated', NULL, 12000000, 1260000, 2580000, 240000, 10740000, 740000, 10000000, 14820000),
         ($1, $12, $3, $11, $8, $9, 'pay', 'calculated', NULL, 25000000, 2100000, 4300000, 400000, 22900000, 900000, 22000000, 29700000)`,
      [
        orgId,
        randomUUID(), entityId, prevRunId, empA, termA,
        randomUUID(), empB, termB,
        randomUUID(), currRunId,
        randomUUID(),
      ],
    );

    const res = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_variance_review_pack', month: '2026-11' },
      { actor: asUser(owner), orgId, idempotencyKey: `hr-vy-var-ref-${randomUUID().slice(0, 10)}` },
    );

    expect(res.pack.kind).toBe('payroll_variance_review_pack');
    if (res.pack.kind === 'payroll_variance_review_pack') {
      expect(res.pack.departments).toHaveLength(1);
      expect(res.pack.departments[0]).toMatchObject({
        suppressed: true,
        deltaNet: null,
        deltaPercent: null,
      });
      expect(res.pack.totalsSuppressed).toBe(true);
      expect(res.pack.totals.net).toEqual({
        current: null,
        baseline: null,
        deltaAmount: null,
        deltaPercent: null,
      });
    }
    expect(JSON.stringify(res)).not.toContain('20000000');
    expect(JSON.stringify(res)).not.toContain('22000000');
  });

  it('uses explicit non-adjacent baselineMonth even when an intervening payroll run exists (#14179)', async () => {
    const db = createDb(appPool);
    const owner = await upsertIdentity(db, {
      issuer: 'hr-vy-var-nonadj',
      subject: `owner-${randomUUID()}`,
      email: `owner-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), 'Vy Variance Non-Adjacent Org');
    const entityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    const deptId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES ($1, $2, $3, 'Ops NonAdj Dept', 'OPS', 'admin', $4)`,
      [orgId, deptId, entityId, owner],
    );

    const emp1 = randomUUID();
    const emp2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee
         (org_id, id, legal_entity_id, department_id, display_name, status, ended_on, created_by)
       VALUES
         ($1, $2, $3, $4, 'NonAdj Emp 1', 'active', NULL, $5),
         ($1, $6, $3, $4, 'NonAdj Emp 2', 'active', NULL, $5)`,
      [orgId, emp1, entityId, deptId, owner, emp2],
    );

    const term1 = randomUUID();
    const term2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', 20000000, $5),
         ($1, $6, $3, $7, '2026-01-01'::date, 'indefinite', 'I', 20000000, $5)`,
      [orgId, term1, entityId, emp1, owner, term2, emp2],
    );

    const janRunId = randomUUID();
    const febRunId = randomUUID();
    const marRunId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_run (org_id, id, legal_entity_id, month, status, working_days)
       VALUES
         ($1, $2, $3, '2026-01', 'draft', 22),
         ($1, $4, $3, '2026-02', 'draft', 20),
         ($1, $5, $3, '2026-03', 'draft', 22)`,
      [orgId, janRunId, entityId, febRunId, marRunId],
    );

    // Jan net total = 30M (15M + 15M); Feb net total = 36M (18M + 18M); Mar net total = 44M (22M + 22M).
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_line
         (org_id, id, legal_entity_id, run_id, employee_id, employment_id, kind, status,
          gross, employee_insurance, employer_insurance, union_fee, taxable_income, pit, net, employer_cost)
       VALUES
         ($1, $2, $3, $4, $5, $6, 'pay', 'calculated', 18000000, 1890000, 3870000, 360000, 16110000, 1110000, 15000000, 22230000),
         ($1, $7, $3, $4, $8, $9, 'pay', 'calculated', 18000000, 1890000, 3870000, 360000, 16110000, 1110000, 15000000, 22230000),
         ($1, $10, $3, $11, $5, $6, 'pay', 'calculated', 21000000, 2100000, 4300000, 400000, 18900000, 900000, 18000000, 25700000),
         ($1, $12, $3, $11, $8, $9, 'pay', 'calculated', 21000000, 2100000, 4300000, 400000, 18900000, 900000, 18000000, 25700000),
         ($1, $13, $3, $14, $5, $6, 'pay', 'calculated', 26000000, 2100000, 4300000, 400000, 23900000, 1900000, 22000000, 30700000),
         ($1, $15, $3, $14, $8, $9, 'pay', 'calculated', 26000000, 2100000, 4300000, 400000, 23900000, 1900000, 22000000, 30700000)`,
      [
        orgId,
        randomUUID(), entityId, janRunId, emp1, term1,
        randomUUID(), emp2, term2,
        randomUUID(), febRunId,
        randomUUID(),
        randomUUID(), marRunId,
        randomUUID(),
      ],
    );
    await adminPool.query(
      `UPDATE ludy_hr.payroll_run
       SET status = 'approved', approved_by = $3, approved_at = now(), approval = '{}'::jsonb
       WHERE org_id = $1 AND id IN ($2, $4)`,
      [orgId, janRunId, owner, febRunId],
    );

    // Explicit baselineMonth=2026-01 bypasses 2026-02 and yields deltaNet = 44M - 30M = 14M (not 8M).
    const res = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_variance_review_pack', month: '2026-03', baselineMonth: '2026-01' },
      { actor: asUser(owner), orgId, idempotencyKey: `hr-vy-var-na-${randomUUID().slice(0, 10)}` },
    );
    expect(res.pack.kind).toBe('payroll_variance_review_pack');
    if (res.pack.kind === 'payroll_variance_review_pack') {
      expect(res.pack.hasRun).toBe(true);
      expect(res.pack.hasBaseline).toBe(true);
      expect(res.pack.baselineMonth).toBe('2026-01');
      expect(res.pack.totals.net.deltaAmount).toBe('14000000');
    }

    // Missing explicit baselineMonth (2025-12) returns 404 instead of silently substituting 2026-02.
    await expect(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'payroll_variance_review_pack', month: '2026-03', baselineMonth: '2025-12' },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'HR_RUN_NOT_FOUND', status: 404 });

    // baselineMonth >= month fails fast with 400 INVALID_INPUT.
    await expect(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'payroll_variance_review_pack', month: '2026-03', baselineMonth: '2026-03' },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT', status: 400 });

    // baselineMonth on non-variance pack fails fast with 400 INVALID_INPUT.
    await expect(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'payroll_close_readiness_pack', month: '2026-03', baselineMonth: '2026-01' },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT', status: 400 });
  });

  it('returns PDPL-safe timesheet_signoff_and_exceptions_pack with single-person suppression and erased exclusion (#14166)', async () => {
    const db = createDb(appPool);
    const owner = await upsertIdentity(db, {
      issuer: 'hr-vy-ts',
      subject: `owner-${randomUUID()}`,
      email: `owner-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });
    const admin = await upsertIdentity(db, {
      issuer: 'hr-vy-ts',
      subject: `admin-${randomUUID()}`,
      email: `admin-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });
    const member = await upsertIdentity(db, {
      issuer: 'hr-vy-ts',
      subject: `member-${randomUUID()}`,
      email: `member-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });
    const ownerB = await upsertIdentity(db, {
      issuer: 'hr-vy-ts',
      subject: `owner-b-${randomUUID()}`,
      email: `owner-b-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });

    const { orgId } = await createOrg(rt, asUser(owner), 'Vy Timesheet Org A');
    const { orgId: orgB } = await createOrg(rt, asUser(ownerB), 'Vy Timesheet Org B');
    const entityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;
    const entityB = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [orgB],
      )
    ).rows[0]!.id;
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member')`,
      [orgId, admin, member],
    );

    const deptMultiId = randomUUID();
    const deptSoloId = randomUUID();
    const deptSolo2Id = randomUUID();
    const deptMultiName = 'Engineering Secret 14166';
    const deptSoloName = 'Solo Finance 14166';
    const deptSolo2Name = 'Solo Legal 14166';
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES
         ($1, $2, $3, $4, 'ENG', 'production', $5),
         ($1, $6, $3, $7, 'FIN', 'admin', $5),
         ($1, $8, $3, $9, 'LEG', 'admin', $5)`,
      [orgId, deptMultiId, entityId, deptMultiName, owner, deptSoloId, deptSoloName, deptSolo2Id, deptSolo2Name],
    );

    const empM1 = randomUUID();
    const empM2 = randomUUID();
    const empSolo = randomUUID();
    const empSolo2 = randomUUID();
    const empErased = randomUUID();
    const nameM1 = 'Nguyen Van One 14166';
    const nameM2 = 'Tran Thi Two 14166';
    const nameSolo = 'Pham Solo 14166';
    const nameSolo2 = 'Le Solo Two 14166';
    const nameErased = 'Erased Ghost 14166';
    const disputeNote = 'Private dispute note for 14166';
    const resolutionNote = 'Private resolution note for 14166';
    const soloDisputeNote = 'Solo employee dispute note for 14166';
    const erasedDisputeNote = 'Erased employee dispute note for 14166';

    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee
         (org_id, id, legal_entity_id, department_id, display_name, status, ended_on, erased_at, created_by)
       VALUES
         ($1, $2, $3, $4, $5, 'active', NULL, NULL, $6),
         ($1, $7, $3, $4, $8, 'active', NULL, NULL, $6),
         ($1, $9, $3, $10, $11, 'active', NULL, NULL, $6),
         ($1, $12, $3, $13, $14, 'active', NULL, NULL, $6),
         ($1, $15, $3, $4, $16, 'ended', '2015-01-01'::date, now(), $6)`,
      [
        orgId, empM1, entityId, deptMultiId, nameM1, owner,
        empM2, nameM2,
        empSolo, deptSoloId, nameSolo,
        empSolo2, deptSolo2Id, nameSolo2,
        empErased, nameErased,
      ],
    );

    const month = '2026-11';
    const periodId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.timesheet_period (org_id, id, legal_entity_id, month, status, published_at, published_by, created_by)
       VALUES ($1, $2, $3, $4, 'published', now(), $5, $5)`,
      [orgId, periodId, entityId, month, owner],
    );

    await adminPool.query(
      `INSERT INTO ludy_hr.timesheet_confirmation
         (org_id, id, legal_entity_id, period_id, employee_id, department_id,
          late_count, early_leave_count, missing_checkout_count,
          status, disputed_at, dispute_reason, resolution_note)
       VALUES
         ($1, $2, $3, $4, $5, $6, 2, 1, 1, 'disputed', now(), $7, $8),
         ($1, $9, $3, $4, $10, $6, 1, 0, 0, 'pending', NULL, NULL, NULL),
         ($1, $11, $3, $4, $12, $13, 5, 0, 0, 'disputed', now(), $14, NULL),
         ($1, $15, $3, $4, $16, $6, 99, 99, 99, 'disputed', now(), $17, NULL)`,
      [
        orgId,
        randomUUID(), entityId, periodId, empM1, deptMultiId, disputeNote, resolutionNote,
        randomUUID(), empM2,
        randomUUID(), empSolo, deptSoloId, soloDisputeNote,
        randomUUID(), empErased, erasedDisputeNote,
      ],
    );

    // Attendance logs: 1 missing checkout + out_of_zone for empM1, plus 1 missing checkout for empErased (must be excluded).
    await adminPool.query(
      `INSERT INTO ludy_hr.attendance_log
         (org_id, id, legal_entity_id, employee_id, work_date, checked_in_at, checked_out_at, status, geofence_status, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-11-05'::date, '2026-11-05T01:00:00Z'::timestamptz, NULL, 'missing_checkout', 'out_of_zone', $5),
         ($1, $6, $3, $7, '2026-11-06'::date, '2026-11-06T01:00:00Z'::timestamptz, NULL, 'missing_checkout', 'not_configured', $5)`,
      [orgId, randomUUID(), entityId, empM1, owner, randomUUID(), empErased],
    );

    // Overtime requests: 2 approved (40h total) + 1 pending_final (14h) -> triggers daily_combined_12h_exceeded & monthly_ot_exceeded.
    await adminPool.query(
      `INSERT INTO ludy_hr.overtime_request
         (org_id, id, legal_entity_id, employee_id, department_id, month, work_date, hours, day_type, status, created_by)
       VALUES
         ($1, $2, $3, $4, $5, $6, '2026-11-02'::date, 20.00, 'weekday', 'approved', $7),
         ($1, $8, $3, $4, $5, $6, '2026-11-03'::date, 20.00, 'weekday', 'approved', $7),
         ($1, $9, $3, $4, $5, $6, '2026-11-10'::date, 14.00, 'weekday', 'pending_final', $7)`,
      [orgId, randomUUID(), entityId, empM1, deptMultiId, month, owner, randomUUID(), randomUUID()],
    );

    // Authorization checks: member 403, agent 403, mcp 403, cross-admin 403, null owner 409, cross-org 404.
    await expect(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'timesheet_signoff_and_exceptions_pack', month },
        { actor: asUser(member), orgId, idempotencyKey: `hr-vy-ts-mem-${randomUUID().slice(0, 8)}` },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    await expect(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'timesheet_signoff_and_exceptions_pack', month },
        {
          actor: { type: 'agent' as const, agentId: randomUUID(), kind: 'member_vy', userId: owner } as never,
          orgId,
          idempotencyKey: `hr-vy-ts-vy-${randomUUID().slice(0, 8)}`,
        },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    const companyGrantId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
       VALUES ($1, $2, $3, $4, 'Vy MCP', 'client.example.com', ARRAY['ludy.read'], $5, now(), now() + interval '30 days', $3, 'company')`,
      [orgId, companyGrantId, owner, `client-${companyGrantId}`, `oauth-${companyGrantId}`],
    );

    await expect(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'timesheet_signoff_and_exceptions_pack', month },
        {
          actor: {
            ...asUser(owner),
            mcp: {
              grantId: companyGrantId,
              clientId: `client-${companyGrantId}`,
              clientName: 'Vy MCP',
              scopes: ['ludy.read'],
              kind: 'company' as const,
            },
          },
          orgId,
          idempotencyKey: `hr-vy-ts-mcp-${randomUUID().slice(0, 8)}`,
        },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    await expect(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'timesheet_signoff_and_exceptions_pack', month, expectedOwnerUserId: admin },
        { actor: asUser(owner), orgId, idempotencyKey: `hr-vy-ts-xa-${randomUUID().slice(0, 8)}` },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    await expect(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'timesheet_signoff_and_exceptions_pack', month, expectedOwnerUserId: null },
        { actor: asUser(owner), orgId, idempotencyKey: `hr-vy-ts-null-${randomUUID().slice(0, 8)}` },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'ROUTINE_OWNER_INELIGIBLE' });

    await expect(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'timesheet_signoff_and_exceptions_pack', month, legalEntityId: entityB },
        { actor: asUser(owner), orgId, idempotencyKey: `hr-vy-ts-xo-${randomUUID().slice(0, 8)}` },
      ),
    ).rejects.toMatchObject({ status: 404, code: 'HR_LEGAL_ENTITY_NOT_FOUND' });

    const res = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'timesheet_signoff_and_exceptions_pack', month, stageTasks: true },
      { actor: asUser(owner), orgId, idempotencyKey: `hr-vy-ts-ok-${randomUUID().slice(0, 8)}` },
    );

    expect(res.kind).toBe('timesheet_signoff_and_exceptions_pack');
    expect(res.autoApproved).toBe(0);
    expect(res.autoTerminated).toBe(0);
    expect(res.outboundSendsCreated).toBe(0);
    expect(res.requiresHumanApproval).toBe(true);
    expect(res.stagedTaskIds).toHaveLength(1);
    expect(res.pack.kind).toBe('timesheet_signoff_and_exceptions_pack');
    if (res.pack.kind === 'timesheet_signoff_and_exceptions_pack') {
      expect(res.pack.hasPeriod).toBe(true);
      expect(res.pack.periodStatus).toBe('published');
      // Erased employee row excluded from signoff and exception totals.
      expect(res.pack.signoff).toEqual({
        total: 3,
        pending: 1,
        confirmed: 0,
        disputed: 2,
        resolved: 0,
      });
      expect(res.pack.exceptions).toMatchObject({
        totalBlockers: 7,
        missingCheckoutCount: 1,
        geofenceKioskAnomalyCount: 1,
        pendingOvertimeCount: 1,
        timesheetDisputeCount: 2,
        retainedLockBlockerCount: 1,
        lateCount: 8,
        earlyLeaveCount: 1,
        snapshotMissingCheckoutCount: 1,
        otCapRiskCount: 1,
      });
      expect(res.pack.anomalyKinds).toEqual([{ kind: 'geofence_outside', count: 1 }]);
      expect(res.pack.art107Warnings).toEqual(
        expect.arrayContaining([
          { code: 'daily_combined_12h_exceeded', count: 1 },
          { code: 'monthly_ot_exceeded', count: 1 },
        ]),
      );
      // Complementary suppression: 2 solo departments where only 1 has confirmations must also
      // suppress the multi-person department so org totals minus visible rows cannot isolate it.
      expect(res.pack.suppressedDepartmentCount).toBe(3);
      expect(res.pack.departments).toHaveLength(3);
      for (const sup of res.pack.departments) {
        expect(sup).toMatchObject({
          suppressed: true,
          pendingCount: null,
          confirmedCount: null,
          disputedCount: null,
          resolvedCount: null,
          missingCheckoutCount: null,
          lateCount: null,
          earlyLeaveCount: null,
          geofenceKioskAnomalyCount: null,
          pendingCorrectionCount: null,
          pendingOvertimeCount: null,
          art107WarningCount: null,
        });
      }
    }

    // Strict PDPL zero-leak assertions across the serialized dispatch payload.
    const serialized = JSON.stringify(res);
    for (const forbidden of [
      deptMultiName,
      deptSoloName,
      deptSolo2Name,
      deptMultiId,
      deptSoloId,
      deptSolo2Id,
      empM1,
      empM2,
      empSolo,
      empSolo2,
      empErased,
      nameM1,
      nameM2,
      nameSolo,
      nameSolo2,
      nameErased,
      disputeNote,
      resolutionNote,
      soloDisputeNote,
      erasedDisputeNote,
    ]) {
      expect(serialized, `leaked forbidden value: ${forbidden}`).not.toContain(forbidden);
    }

    // Staged task is generic, zero-count, zero-PII admin-only reminder.
    const taskRow = (
      await adminPool.query<{ title: string; description: string }>(
        `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 AND id = $2`,
        [orgId, res.stagedTaskIds[0]!],
      )
    ).rows[0]!;
    expect(taskRow.title).not.toMatch(/\d/);
    expect(taskRow.description).not.toMatch(/\d/);
    expect(taskRow.description).not.toContain(disputeNote);

    // Unpublished month returns hasPeriod: false cleanly while preserving single-person suppression.
    const emptyRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'timesheet_signoff_and_exceptions_pack', month: '2026-08' },
      { actor: asUser(owner), orgId, idempotencyKey: `hr-vy-ts-empty-${randomUUID().slice(0, 8)}` },
    );
    expect(emptyRes.pack.kind).toBe('timesheet_signoff_and_exceptions_pack');
    if (emptyRes.pack.kind === 'timesheet_signoff_and_exceptions_pack') {
      expect(emptyRes.pack.hasPeriod).toBe(false);
      expect(emptyRes.pack.periodStatus).toBe('not_published');
      expect(emptyRes.pack.signoff.total).toBe(0);
      expect(emptyRes.pack.exceptions.retainedLockBlockerCount).toBe(0);
      expect(emptyRes.pack.suppressedDepartmentCount).toBe(2);
    }

    // Stale snapshot blocker: clean attendance logs + confirmed row + missing_checkout_count = 1
    // must still report totalBlockers >= 1, D1 missingCheckoutCount = 1, canLockTimesheet = false, and draft a task.
    const staleMonth = '2026-09';
    const stalePeriodId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.timesheet_period (org_id, id, legal_entity_id, month, status, published_at, published_by, created_by)
       VALUES ($1, $2, $3, $4, 'published', now(), $5, $5)`,
      [orgId, stalePeriodId, entityId, staleMonth, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.timesheet_confirmation
         (org_id, id, legal_entity_id, period_id, employee_id, department_id,
          late_count, early_leave_count, missing_checkout_count, status, confirmed_at, confirmed_by)
       VALUES
         ($1, $2, $3, $4, $5, $6, 0, 0, 1, 'confirmed', now(), $7),
         ($1, $8, $3, $4, $9, $6, 0, 0, 0, 'confirmed', now(), $7)`,
      [orgId, randomUUID(), entityId, stalePeriodId, empM1, deptMultiId, owner, randomUUID(), empM2],
    );
    const staleRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'timesheet_signoff_and_exceptions_pack', month: staleMonth },
      { actor: asUser(owner), orgId, idempotencyKey: `hr-vy-ts-stale-${randomUUID().slice(0, 8)}` },
    );
    expect(staleRes.pack.kind).toBe('timesheet_signoff_and_exceptions_pack');
    if (staleRes.pack.kind === 'timesheet_signoff_and_exceptions_pack') {
      expect(staleRes.pack.canLockTimesheet).toBe(false);
      expect(staleRes.pack.exceptions.missingCheckoutCount).toBe(1);
      expect(staleRes.pack.exceptions.snapshotMissingCheckoutCount).toBe(1);
      expect(staleRes.pack.exceptions.totalBlockers).toBe(1);
      expect(staleRes.pack.exceptions.retainedLockBlockerCount).toBe(0);
      expect(staleRes.pack.suppressedDepartmentCount).toBe(2);
      expect(staleRes.pack.departments[0]).toMatchObject({
        alias: 'D1',
        headcount: 2,
        suppressed: false,
        missingCheckoutCount: 1,
      });
    }
    expect(staleRes.draftTasks).toHaveLength(1);
    expect(staleRes.summaryVi).toContain('snapshot: 1');

    // Complementary suppression check: 2-dept org (1 multi + 1 solo) must suppress BOTH departments
    // so subtracting the visible department from org totals can never unmask the solo employee.
    const { orgId: compOrgId } = await createOrg(rt, asUser(owner), 'Vy Timesheet Comp Suppression Org');
    const compEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [compOrgId],
      )
    ).rows[0]!.id;
    const compDeptMulti = randomUUID();
    const compDeptSolo = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES
         ($1, $2, $3, 'Comp Multi 14166', 'CM', 'production', $4),
         ($1, $5, $3, 'Comp Solo 14166', 'CS', 'admin', $4)`,
      [compOrgId, compDeptMulti, compEntityId, owner, compDeptSolo],
    );
    const compE1 = randomUUID();
    const compE2 = randomUUID();
    const compE3 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee
         (org_id, id, legal_entity_id, department_id, display_name, status, ended_on, created_by)
       VALUES
         ($1, $2, $3, $4, 'Comp Emp 1', 'active', NULL, $5),
         ($1, $6, $3, $4, 'Comp Emp 2', 'active', NULL, $5),
         ($1, $7, $3, $8, 'Comp Solo Emp', 'active', NULL, $5)`,
      [compOrgId, compE1, compEntityId, compDeptMulti, owner, compE2, compE3, compDeptSolo],
    );
    const compPeriodId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.timesheet_period (org_id, id, legal_entity_id, month, status, published_at, published_by, created_by)
       VALUES ($1, $2, $3, $4, 'published', now(), $5, $5)`,
      [compOrgId, compPeriodId, compEntityId, month, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.timesheet_confirmation
         (org_id, id, legal_entity_id, period_id, employee_id, department_id,
          late_count, early_leave_count, missing_checkout_count, status)
       VALUES
         ($1, $2, $3, $4, $5, $6, 2, 0, 0, 'confirmed'),
         ($1, $7, $3, $4, $8, $6, 1, 0, 0, 'confirmed'),
         ($1, $9, $3, $4, $10, $11, 5, 0, 0, 'disputed')`,
      [
        compOrgId,
        randomUUID(), compEntityId, compPeriodId, compE1, compDeptMulti,
        randomUUID(), compE2,
        randomUUID(), compE3, compDeptSolo,
      ],
    );
    const compRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'timesheet_signoff_and_exceptions_pack', month },
      { actor: asUser(owner), orgId: compOrgId, idempotencyKey: `hr-vy-ts-comp-${randomUUID().slice(0, 8)}` },
    );
    expect(compRes.pack.kind).toBe('timesheet_signoff_and_exceptions_pack');
    if (compRes.pack.kind === 'timesheet_signoff_and_exceptions_pack') {
      expect(compRes.pack.suppressedDepartmentCount).toBe(2);
      expect(compRes.pack.departments.every((d) => d.suppressed && d.lateCount === null && d.disputedCount === null)).toBe(true);
    }
  });

  it('prevents differencing with 2 masked departments and surfaces erased-employee lock blockers without PII (#14215)', async () => {
    const db = createDb(appPool);
    const owner = await upsertIdentity(db, {
      issuer: 'hr-vy-14215',
      subject: `owner-${randomUUID()}`,
      email: `owner-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });
    const month = '2026-11';

    // 1. Two solo departments where ONLY 1 has confirmations + one 2-person department:
    // all 3 departments must be suppressed so org totals minus visible rows cannot isolate the solo row.
    const { orgId: oneConfOrgId } = await createOrg(rt, asUser(owner), 'Vy TS 2-Masked 1-Conf Org');
    const oneConfEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [oneConfOrgId],
      )
    ).rows[0]!.id;
    const dMulti = randomUUID();
    const dSoloA = randomUUID();
    const dSoloB = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES
         ($1, $2, $3, 'Multi 14215', 'M1', 'production', $4),
         ($1, $5, $3, 'Solo A 14215', 'SA', 'admin', $4),
         ($1, $6, $3, 'Solo B 14215', 'SB', 'admin', $4)`,
      [oneConfOrgId, dMulti, oneConfEntityId, owner, dSoloA, dSoloB],
    );
    const e1 = randomUUID();
    const e2 = randomUUID();
    const eSoloA = randomUUID();
    const eSoloB = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee
         (org_id, id, legal_entity_id, department_id, display_name, status, ended_on, created_by)
       VALUES
         ($1, $2, $3, $4, 'Emp Multi 1', 'active', NULL, $5),
         ($1, $6, $3, $4, 'Emp Multi 2', 'active', NULL, $5),
         ($1, $7, $3, $8, 'Emp Solo A', 'active', NULL, $5),
         ($1, $9, $3, $10, 'Emp Solo B', 'active', NULL, $5)`,
      [oneConfOrgId, e1, oneConfEntityId, dMulti, owner, e2, eSoloA, dSoloA, eSoloB, dSoloB],
    );
    const periodOneConf = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.timesheet_period (org_id, id, legal_entity_id, month, status, published_at, published_by, created_by)
       VALUES ($1, $2, $3, $4, 'published', now(), $5, $5)`,
      [oneConfOrgId, periodOneConf, oneConfEntityId, month, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.timesheet_confirmation
         (org_id, id, legal_entity_id, period_id, employee_id, department_id,
          late_count, early_leave_count, missing_checkout_count, status)
       VALUES
         ($1, $2, $3, $4, $5, $6, 1, 0, 0, 'confirmed'),
         ($1, $7, $3, $4, $8, $6, 2, 0, 0, 'confirmed'),
         ($1, $9, $3, $4, $10, $11, 7, 3, 0, 'disputed')`,
      [
        oneConfOrgId,
        randomUUID(), oneConfEntityId, periodOneConf, e1, dMulti,
        randomUUID(), e2,
        randomUUID(), eSoloA, dSoloA,
      ],
    );

    const oneConfRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'timesheet_signoff_and_exceptions_pack', month },
      { actor: asUser(owner), orgId: oneConfOrgId, idempotencyKey: `hr-vy-ts-14215-a1-${randomUUID().slice(0, 8)}` },
    );
    expect(oneConfRes.pack.kind).toBe('timesheet_signoff_and_exceptions_pack');
    if (oneConfRes.pack.kind === 'timesheet_signoff_and_exceptions_pack') {
      expect(oneConfRes.pack.suppressedDepartmentCount).toBe(3);
      expect(oneConfRes.pack.departments).toHaveLength(3);
      expect(
        oneConfRes.pack.departments.every(
          (d) =>
            d.suppressed &&
            d.pendingCount === null &&
            d.confirmedCount === null &&
            d.disputedCount === null &&
            d.resolvedCount === null &&
            d.missingCheckoutCount === null &&
            d.lateCount === null &&
            d.earlyLeaveCount === null,
        ),
      ).toBe(true);
      // Verify no visible department exists to subtract from org totals.
      expect(oneConfRes.pack.departments.filter((d) => !d.suppressed)).toHaveLength(0);
      expect(oneConfRes.pack.signoff).toEqual({
        total: 3,
        pending: 0,
        confirmed: 2,
        disputed: 1,
        resolved: 0,
      });
    }

    // Adding a confirmation for the second solo department makes residual k = 2 across 2 masked
    // departments, so the multi-person department stays visible again.
    await adminPool.query(
      `INSERT INTO ludy_hr.timesheet_confirmation
         (org_id, id, legal_entity_id, period_id, employee_id, department_id,
          late_count, early_leave_count, missing_checkout_count, status)
       VALUES ($1, $2, $3, $4, $5, $6, 0, 0, 0, 'confirmed')`,
      [oneConfOrgId, randomUUID(), oneConfEntityId, periodOneConf, eSoloB, dSoloB],
    );
    const twoConfRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'timesheet_signoff_and_exceptions_pack', month },
      { actor: asUser(owner), orgId: oneConfOrgId, idempotencyKey: `hr-vy-ts-14215-a2-${randomUUID().slice(0, 8)}` },
    );
    expect(twoConfRes.pack.kind).toBe('timesheet_signoff_and_exceptions_pack');
    if (twoConfRes.pack.kind === 'timesheet_signoff_and_exceptions_pack') {
      expect(twoConfRes.pack.suppressedDepartmentCount).toBe(2);
      expect(twoConfRes.pack.departments.filter((d) => !d.suppressed)).toHaveLength(1);
      expect(twoConfRes.pack.departments[0]).toMatchObject({
        alias: 'D1',
        headcount: 2,
        suppressed: false,
        confirmedCount: 2,
        lateCount: 3,
      });
    }

    // 2. Erased-employee-only pending confirmation still blocks locking: keep erased details
    // excluded from signoff counts while surfacing retainedLockBlockerCount + totalBlockers + task.
    const { orgId: erasedOrgId } = await createOrg(rt, asUser(owner), 'Vy TS Erased Blocker Org');
    const erasedEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [erasedOrgId],
      )
    ).rows[0]!.id;
    const erasedEmpId = randomUUID();
    const erasedName = 'Erased Only Blocker 14215';
    const erasedReason = 'Private erased blocker note 14215';
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee
         (org_id, id, legal_entity_id, display_name, status, ended_on, erased_at, created_by)
       VALUES ($1, $2, $3, $4, 'ended', '2015-01-01'::date, now(), $5)`,
      [erasedOrgId, erasedEmpId, erasedEntityId, erasedName, owner],
    );
    const erasedPeriodId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.timesheet_period (org_id, id, legal_entity_id, month, status, published_at, published_by, created_by)
       VALUES ($1, $2, $3, $4, 'published', now(), $5, $5)`,
      [erasedOrgId, erasedPeriodId, erasedEntityId, month, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.timesheet_confirmation
         (org_id, id, legal_entity_id, period_id, employee_id,
          late_count, early_leave_count, missing_checkout_count, status, dispute_reason)
       VALUES ($1, $2, $3, $4, $5, 42, 13, 9, 'pending', $6)`,
      [erasedOrgId, randomUUID(), erasedEntityId, erasedPeriodId, erasedEmpId, erasedReason],
    );

    const erasedRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'timesheet_signoff_and_exceptions_pack', month, stageTasks: true },
      { actor: asUser(owner), orgId: erasedOrgId, idempotencyKey: `hr-vy-ts-14215-er-${randomUUID().slice(0, 8)}` },
    );
    expect(erasedRes.pack.kind).toBe('timesheet_signoff_and_exceptions_pack');
    if (erasedRes.pack.kind === 'timesheet_signoff_and_exceptions_pack') {
      expect(erasedRes.pack.canLockTimesheet).toBe(false);
      expect(erasedRes.pack.signoff).toEqual({
        total: 0,
        pending: 0,
        confirmed: 0,
        disputed: 0,
        resolved: 0,
      });
      expect(erasedRes.pack.exceptions).toMatchObject({
        retainedLockBlockerCount: 1,
        totalBlockers: 1,
        lateCount: 0,
        earlyLeaveCount: 0,
        snapshotMissingCheckoutCount: 0,
      });
      expect(erasedRes.pack.departments).toHaveLength(0);
    }
    expect(erasedRes.draftTasks).toHaveLength(1);
    expect(erasedRes.draftTasks[0]).toMatchObject({
      key: 'timesheet.signoff_exceptions_review',
      priority: 'high',
      count: 1,
    });
    expect(erasedRes.stagedTaskIds).toHaveLength(1);
    expect(erasedRes.summaryEn).toContain('retained lock blocker');
    expect(erasedRes.summaryVi).toContain('hồ sơ đã xóa');

    const erasedSerialized = JSON.stringify(erasedRes);
    for (const secret of [erasedEmpId, erasedName, erasedReason]) {
      expect(erasedSerialized, `leaked erased value: ${secret}`).not.toContain(secret);
    }
    const erasedContentSerialized = JSON.stringify({
      pack: erasedRes.pack,
      draftTasks: erasedRes.draftTasks,
      summaryVi: erasedRes.summaryVi,
      summaryEn: erasedRes.summaryEn,
    });
    for (const secret of ['42', '13', '9']) {
      expect(erasedContentSerialized, `leaked erased metric: ${secret}`).not.toContain(secret);
    }

    // Once the period is force-locked, the retained erased confirmation no longer blocks locking.
    await adminPool.query(
      `UPDATE ludy_hr.timesheet_period
       SET status = 'locked', locked_at = now(), locked_by = $2
       WHERE org_id = $1 AND id = $3`,
      [erasedOrgId, owner, erasedPeriodId],
    );
    const lockedErasedRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'timesheet_signoff_and_exceptions_pack', month },
      { actor: asUser(owner), orgId: erasedOrgId, idempotencyKey: `hr-vy-ts-14215-lk-${randomUUID().slice(0, 8)}` },
    );
    expect(lockedErasedRes.pack.kind).toBe('timesheet_signoff_and_exceptions_pack');
    if (lockedErasedRes.pack.kind === 'timesheet_signoff_and_exceptions_pack') {
      expect(lockedErasedRes.pack.periodStatus).toBe('locked');
      expect(lockedErasedRes.pack.exceptions.retainedLockBlockerCount).toBe(0);
      expect(lockedErasedRes.pack.exceptions.totalBlockers).toBe(0);
    }
    expect(lockedErasedRes.draftTasks).toHaveLength(0);
  });

  it('enforces RBAC, PDPL single-person + complementary suppression, AI-off determinism, and zero PII for pit_annual_reconcile_pack (#14190)', async () => {
    const db = createDb(appPool);
    const owner = await upsertIdentity(db, {
      issuer: 'hr-vy-pit',
      subject: `owner-${randomUUID()}`,
      email: `owner-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });
    const admin = await upsertIdentity(db, {
      issuer: 'hr-vy-pit',
      subject: `admin-${randomUUID()}`,
      email: `admin-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });
    const member = await upsertIdentity(db, {
      issuer: 'hr-vy-pit',
      subject: `member-${randomUUID()}`,
      email: `member-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });

    const { orgId } = await createOrg(rt, asUser(owner), 'Vy PIT Annual Test Org');
    const { orgId: orgB } = await createOrg(rt, asUser(owner), 'Vy PIT Annual Other Org');
    const entityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;
    const entityB = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [orgB],
      )
    ).rows[0]!.id;
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member')`,
      [orgId, admin, member],
    );

    const readiness = await rt.query<HrVyOpsReadinessResult>(
      HR_VY_OPS_READINESS_QUERY,
      {},
      { actor: asUser(owner), orgId },
    );
    expect(readiness.supportedPacks).toContain('pit_annual_reconcile_pack');
    expect(readiness.supportedPacks).toContain('payroll_budget_and_dept_cost_pack');
    expect(readiness.supportedPacks).toContain('contractors_and_recruiting_pipeline_pack');
    expect(readiness.supportedPacks).toContain('offboarding_expenses_and_commission_pack');
    expect(readiness.supportedPacks).toContain('certificates_and_discipline_compliance_pack');
    expect(readiness.supportedPacks).toHaveLength(12);

    const taxYear = 2026;
    const month = `${taxYear}-12`;

    // Helper: insert frozen payroll run with lines (respecting payroll_frozen_guard trigger).
    const seedFrozenRun = async (
      targetOrg: string,
      targetEntity: string,
      runMonth: string,
      lines: Array<{ employeeId: string; pit: string }>,
    ) => {
      const runId = randomUUID();
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_run (org_id, id, legal_entity_id, month, status, working_days, created_by)
         VALUES ($1, $2, $3, $4, 'draft', 22, $5)`,
        [targetOrg, runId, targetEntity, runMonth, owner],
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
          [targetOrg, randomUUID(), targetEntity, runId, line.employeeId, line.pit, owner],
        );
      }
      await adminPool.query(
        `UPDATE ludy_hr.payroll_run
         SET status = 'approved', approved_by = $3, approved_at = now(), approval = '{}'::jsonb
         WHERE org_id = $1 AND id = $2`,
        [targetOrg, runId, owner],
      );
    };

    // Case 1: Single-taxpayer org (1 employee with PIT = 1234567.00, 1 employee with PIT = 0.00).
    // Even though 2 employees exist, only 1 pays PIT -> MUST suppress employeePitTotal AND all annual totals.
    const soloEmp = randomUUID();
    const zeroEmp = randomUUID();
    const soloName = 'PIT Solo Taxpayer Synthetic';
    const zeroName = 'PIT Zero Taxpayer Synthetic';
    const empNote = 'Private emp note 14190';
    const hrNote = 'Private HR note 14190';
    const certRef = 'CERT-REF-14190';
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $3, $4, 'active', $5),
         ($1, $6, $3, $7, 'active', $5)`,
      [orgId, soloEmp, entityId, soloName, owner, zeroEmp, zeroName],
    );
    await seedFrozenRun(orgId, entityId, '2026-03', [
      { employeeId: soloEmp, pit: '1234567.00' },
      { employeeId: zeroEmp, pit: '0.00' },
    ]);
    await adminPool.query(
      `INSERT INTO ludy_hr.pit_finalization_item
         (org_id, id, legal_entity_id, tax_year, employee_id, eligibility_status,
          authorization_status, certificate_03_issued, certificate_03_ref, employee_note, hr_note)
       VALUES
         ($1, $2, $3, $4, $5, 'eligible', 'pending_employee', false, NULL, $6, $7),
         ($1, $8, $3, $4, $9, 'ineligible_mid_year', 'declined', false, $10, NULL, NULL)`,
      [orgId, randomUUID(), entityId, taxYear, soloEmp, empNote, hrNote, randomUUID(), zeroEmp, certRef],
    );

    // Authorization checks: member 403, agent 403, mcp 403, cross-admin 403, null owner 409, cross-org 404.
    await expect(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'pit_annual_reconcile_pack', month },
        { actor: asUser(member), orgId, idempotencyKey: `hr-vy-pit-mem-${randomUUID().slice(0, 8)}` },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    await expect(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'pit_annual_reconcile_pack', month },
        {
          actor: { type: 'agent' as const, agentId: randomUUID(), kind: 'member_vy', userId: owner } as never,
          orgId,
          idempotencyKey: `hr-vy-pit-vy-${randomUUID().slice(0, 8)}`,
        },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    const companyGrantId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
       VALUES ($1, $2, $3, $4, 'Vy MCP', 'client.example.com', ARRAY['ludy.read'], $5, now(), now() + interval '30 days', $3, 'company')`,
      [orgId, companyGrantId, owner, `client-${companyGrantId}`, `oauth-${companyGrantId}`],
    );

    await expect(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'pit_annual_reconcile_pack', month },
        {
          actor: {
            ...asUser(owner),
            mcp: {
              grantId: companyGrantId,
              clientId: `client-${companyGrantId}`,
              clientName: 'Vy MCP',
              scopes: ['ludy.read'],
              kind: 'company' as const,
            },
          },
          orgId,
          idempotencyKey: `hr-vy-pit-mcp-${randomUUID().slice(0, 8)}`,
        },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    await expect(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'pit_annual_reconcile_pack', month, expectedOwnerUserId: admin },
        { actor: asUser(owner), orgId, idempotencyKey: `hr-vy-pit-xa-${randomUUID().slice(0, 8)}` },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    await expect(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'pit_annual_reconcile_pack', month, expectedOwnerUserId: null },
        { actor: asUser(owner), orgId, idempotencyKey: `hr-vy-pit-null-${randomUUID().slice(0, 8)}` },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'ROUTINE_OWNER_INELIGIBLE' });

    await expect(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'pit_annual_reconcile_pack', month, legalEntityId: entityB },
        { actor: asUser(owner), orgId, idempotencyKey: `hr-vy-pit-xo-${randomUUID().slice(0, 8)}` },
      ),
    ).rejects.toMatchObject({ status: 404, code: 'HR_LEGAL_ENTITY_NOT_FOUND' });

    const soloRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month, stageTasks: true },
      { actor: asUser(owner), orgId, idempotencyKey: `hr-vy-pit-solo-${randomUUID().slice(0, 8)}` },
    );

    expect(soloRes.kind).toBe('pit_annual_reconcile_pack');
    expect(soloRes.ai).toBe('off');
    expect(soloRes.fallback).toBe(false);
    expect(soloRes.autoApproved).toBe(0);
    expect(soloRes.autoTerminated).toBe(0);
    expect(soloRes.outboundSendsCreated).toBe(0);
    expect(soloRes.requiresHumanApproval).toBe(true);
    expect(soloRes.stagedTaskIds).toHaveLength(1);
    expect(soloRes.pack.kind).toBe('pit_annual_reconcile_pack');
    if (soloRes.pack.kind === 'pit_annual_reconcile_pack') {
      expect(soloRes.pack.taxYear).toBe(taxYear);
      expect(soloRes.pack.glAvailable).toBe(false);
      expect(soloRes.pack.status).toBe('unposted');
      expect(soloRes.pack.employeePitSuppressed).toBe(true);
      expect(soloRes.pack.contractorPitSuppressed).toBe(false);
      expect(soloRes.pack.totalsSuppressed).toBe(true);
      expect(soloRes.pack.totals).toEqual({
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
      });
      expect(soloRes.pack.discrepancies).toMatchObject({
        unpostedMonths: 1,
        notDueMonths: 11,
        frozenRunCount: 1,
      });
      expect(soloRes.pack.suppressedMonthCount).toBe(1);
      const march = soloRes.pack.months.find((m) => m.month === '2026-03')!;
      expect(march).toMatchObject({
        suppressed: true,
        status: 'unposted',
        employeePit: null,
        contractorPit: null,
        expectedPit: null,
        gl3335Credit: null,
        gl3335Debit: null,
        delta: null,
      });
      expect(soloRes.pack.checklist).toMatchObject({
        total: 2,
        eligible: 1,
        pendingAuth: 1,
        declined: 1,
        missing03Tncn: 1,
      });
    }
    // When GL 3335 is unavailable, draft medium-priority GL availability + checklist tasks (never high unposted).
    expect(soloRes.draftTasks).toEqual([
      expect.objectContaining({ key: 'pit_annual.gl_unavailable', priority: 'medium', count: 1 }),
      expect.objectContaining({ key: 'pit_annual.checklist_review', priority: 'medium', count: 2 }),
    ]);
    expect(soloRes.summaryVi).toContain('ẩn tổng năm');

    const soloSerialized = JSON.stringify(soloRes);
    for (const forbidden of [
      soloEmp,
      zeroEmp,
      soloName,
      zeroName,
      empNote,
      hrNote,
      certRef,
      '1234567',
      'Vy PIT Annual Test Org',
    ]) {
      expect(soloSerialized, `leaked forbidden value: ${forbidden}`).not.toContain(forbidden);
    }

    // Staged task is generic, zero-count, zero-PII admin-only reminder.
    const taskRow = (
      await adminPool.query<{ title: string; description: string }>(
        `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 AND id = $2`,
        [orgId, soloRes.stagedTaskIds[0]!],
      )
    ).rows[0]!;
    expect(taskRow.title).not.toMatch(/\d/);
    expect(taskRow.description).not.toMatch(/\d/);
    expect(taskRow.description).not.toContain('1234567');

    // Case 2: Complementary suppression across months (2 employees in M02 & M03 + 1 solo contractor in M02).
    const { orgId: compOrgId } = await createOrg(rt, asUser(owner), 'Vy PIT Comp Suppression Org');
    const compEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [compOrgId],
      )
    ).rows[0]!.id;
    const compE1 = randomUUID();
    const compE2 = randomUUID();
    const compCon = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $3, 'PIT Comp Emp A', 'active', $4),
         ($1, $5, $3, 'PIT Comp Emp B', 'active', $4)`,
      [compOrgId, compE1, compEntityId, owner, compE2],
    );
    await seedFrozenRun(compOrgId, compEntityId, '2026-02', [
      { employeeId: compE1, pit: '1000000.00' },
      { employeeId: compE2, pit: '2000000.00' },
    ]);
    await seedFrozenRun(compOrgId, compEntityId, '2026-03', [
      { employeeId: compE1, pit: '1500000.00' },
      { employeeId: compE2, pit: '2500000.00' },
    ]);
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor (org_id, id, legal_entity_id, display_name, residency_status, status, created_by)
       VALUES ($1, $2, $3, 'PIT Comp Contractor Solo', 'resident', 'active', $4)`,
      [compOrgId, compCon, compEntityId, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor_payout
         (org_id, id, legal_entity_id, contractor_id, payout_month, payout_date, description,
          cost_function, gross_amount, pit_rate, pit_amount, net_amount, status, approved_by, approved_at, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-02', '2026-02-15'::date, 'Design work',
          'admin', 5000000, 0.1, 500000, 4500000, 'approved', $5, now(), $5)`,
      [compOrgId, randomUUID(), compEntityId, compCon, owner],
    );

    const compRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month },
      { actor: asUser(owner), orgId: compOrgId, idempotencyKey: `hr-vy-pit-comp-${randomUUID().slice(0, 8)}` },
    );
    expect(compRes.pack.kind).toBe('pit_annual_reconcile_pack');
    if (compRes.pack.kind === 'pit_annual_reconcile_pack') {
      expect(compRes.pack.contractorPitSuppressed).toBe(true);
      expect(compRes.pack.employeePitSuppressed).toBe(false);
      expect(compRes.pack.totalsSuppressed).toBe(true);
      expect(compRes.pack.totals.contractorPitTotal).toBeNull();
      expect(compRes.pack.totals.employeePitTotal).toBeNull();
      expect(compRes.pack.totals.expectedTotalPit).toBeNull();
      expect(compRes.pack.suppressedMonthCount).toBe(2);
      const feb = compRes.pack.months.find((m) => m.month === '2026-02')!;
      const mar = compRes.pack.months.find((m) => m.month === '2026-03')!;
      expect(feb.suppressed).toBe(true);
      expect(mar.suppressed).toBe(true);
      expect(feb.expectedPit).toBeNull();
      expect(mar.expectedPit).toBeNull();
    }
    expect(JSON.stringify(compRes)).not.toContain('500000');
    expect(JSON.stringify(compRes)).not.toContain('PIT Comp Contractor Solo');
    expect(JSON.stringify(compRes)).not.toContain(compCon);

    // Case 3: Multi-person safe org (2 employees with PIT in M01 & M02, 0 contractors) exposes aggregates cleanly.
    const { orgId: safeOrgId } = await createOrg(rt, asUser(owner), 'Vy PIT Safe Org');
    const safeEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [safeOrgId],
      )
    ).rows[0]!.id;
    const safeE1 = randomUUID();
    const safeE2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $3, 'PIT Safe Emp A', 'active', $4),
         ($1, $5, $3, 'PIT Safe Emp B', 'active', $4)`,
      [safeOrgId, safeE1, safeEntityId, owner, safeE2],
    );
    await seedFrozenRun(safeOrgId, safeEntityId, '2026-01', [
      { employeeId: safeE1, pit: '1000000.00' },
      { employeeId: safeE2, pit: '2000000.00' },
    ]);
    await seedFrozenRun(safeOrgId, safeEntityId, '2026-02', [
      { employeeId: safeE1, pit: '1200000.00' },
      { employeeId: safeE2, pit: '1800000.00' },
    ]);

    const safeRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month },
      { actor: asUser(owner), orgId: safeOrgId, idempotencyKey: `hr-vy-pit-safe-${randomUUID().slice(0, 8)}` },
    );
    expect(safeRes.pack.kind).toBe('pit_annual_reconcile_pack');
    if (safeRes.pack.kind === 'pit_annual_reconcile_pack') {
      expect(safeRes.pack.totalsSuppressed).toBe(false);
      expect(safeRes.pack.employeePitSuppressed).toBe(false);
      expect(safeRes.pack.contractorPitSuppressed).toBe(false);
      expect(safeRes.pack.suppressedMonthCount).toBe(0);
      expect(safeRes.pack.totals.employeePitTotal).toBe('6000000');
      expect(safeRes.pack.totals.contractorPitTotal).toBe('0');
      expect(safeRes.pack.totals.expectedTotalPit).toBe('6000000');
      expect(safeRes.pack.discrepancies).toMatchObject({
        unpostedMonths: 2,
        notDueMonths: 10,
        frozenRunCount: 2,
      });
    }
    expect(JSON.stringify(safeRes)).not.toContain(safeE1);
    expect(JSON.stringify(safeRes)).not.toContain(safeE2);
    expect(JSON.stringify(safeRes)).not.toContain('PIT Safe Emp A');

    // Case 4: Real-Postgres next-month GL 3335 remittance leak guard (finance.ledger.period available).
    // March has 1 solo employee (1234567.00); April has 0 employees but pays 1234567 via GL 3335 debit.
    const makeGlRuntime = (
      ledgerByPeriod: Record<string, { openingCredit: string; debit: string; credit: string; closingCredit: string }>,
    ) => {
      const shippedWithFinance = ['kernel', 'hr', 'finance'] as const;
      const ledgerStub = defineQuery({
        name: 'finance.ledger.period',
        input: zHouseholdS1aGet,
        access: ['owner', 'admin'],
        handler: async (_ctx, inp) => {
          const row = ledgerByPeriod[inp.period] ?? {
            openingCredit: '0',
            debit: '0',
            credit: '0',
            closingCredit: '0',
          };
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
        manifests: [kernelManifest.tables, hrManifest.tables],
        subjectVault: new SubjectVault(
          new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]).deriveKeys(SUBJECT_WRAP_INFO),
        ),
        readAuditKey: randomBytes(32),
      }).register({
        commands: [...buildKernelCommands({ shippedModules: shippedWithFinance }), ...hrCommands],
        queries: [
          ...kernelQueries({
            inboundDomain: null,
            apps: { shipped: shippedWithFinance, deployment: shippedWithFinance, entitlements: async () => ['full'] },
          }),
          ...hrQueries,
          ledgerStub,
        ],
      });
    };

    const remitRt = makeGlRuntime({
      '2026': { openingCredit: '0', credit: '1234567', debit: '1234567', closingCredit: '0' },
      '2026-03': { openingCredit: '0', credit: '1234567', debit: '0', closingCredit: '1234567' },
      '2026-04': { openingCredit: '1234567', credit: '0', debit: '1234567', closingCredit: '0' },
    });
    const remitRes = await remitRt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month },
      { actor: asUser(owner), orgId, idempotencyKey: `hr-vy-pit-remit-${randomUUID().slice(0, 8)}` },
    );
    expect(remitRes.pack.kind).toBe('pit_annual_reconcile_pack');
    if (remitRes.pack.kind === 'pit_annual_reconcile_pack') {
      expect(remitRes.pack.glAvailable).toBe(true);
      expect(remitRes.pack.totalsSuppressed).toBe(true);
      const apr = remitRes.pack.months.find((m) => m.month === '2026-04')!;
      expect(apr.gl3335Credit).toBeNull();
      expect(apr.gl3335Debit).toBeNull();
      expect(apr.delta).toBeNull();
    }
    expect(JSON.stringify(remitRes)).not.toContain('1234567');

    // Case 5: Previous-year Q4 solo taxpayer (November, with empty December) guard on opening/closing/annual GL and monthly GL rows.
    await seedFrozenRun(safeOrgId, safeEntityId, '2025-11', [
      { employeeId: safeE1, pit: '777777.00' },
    ]);
    const prevDecRt = makeGlRuntime({
      '2026': { openingCredit: '777777', credit: '6000000', debit: '6777777', closingCredit: '0' },
      '2026-01': { openingCredit: '777777', credit: '3000000', debit: '3777777', closingCredit: '0' },
      '2026-02': { openingCredit: '0', credit: '3000000', debit: '3000000', closingCredit: '0' },
    });
    const prevDecRes = await prevDecRt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month },
      { actor: asUser(owner), orgId: safeOrgId, idempotencyKey: `hr-vy-pit-prev-${randomUUID().slice(0, 8)}` },
    );
    expect(prevDecRes.pack.kind).toBe('pit_annual_reconcile_pack');
    if (prevDecRes.pack.kind === 'pit_annual_reconcile_pack') {
      expect(prevDecRes.pack.glAvailable).toBe(true);
      expect(prevDecRes.pack.totalsSuppressed).toBe(false);
      expect(prevDecRes.pack.totals.expectedTotalPit).toBe('6000000');
      expect(prevDecRes.pack.totals.gl3335OpeningCredit).toBeNull();
      expect(prevDecRes.pack.totals.gl3335OpeningDebit).toBeNull();
      expect(prevDecRes.pack.totals.gl3335AnnualCredit).toBeNull();
      expect(prevDecRes.pack.totals.gl3335AnnualDebit).toBeNull();
      expect(prevDecRes.pack.totals.gl3335ClosingCredit).toBeNull();
      expect(prevDecRes.pack.totals.gl3335ClosingDebit).toBeNull();
      expect(prevDecRes.pack.totals.annualDelta).toBeNull();
      expect(prevDecRes.pack.totals.unpaidRemaining).toBeNull();
      const jan = prevDecRes.pack.months.find((m) => m.month === '2026-01')!;
      expect(jan.gl3335Debit).toBeNull();
      expect(jan.gl3335Credit).toBeNull();
      expect(jan.delta).toBeNull();
    }
    expect(JSON.stringify(prevDecRes)).not.toContain('777777');

    // Case 5b: Zero opening balance with a late-posted prior-year solo accrual in January.
    const latePostRt = makeGlRuntime({
      '2026': { openingCredit: '0', credit: '6777777', debit: '6777777', closingCredit: '0' },
      '2026-01': { openingCredit: '0', credit: '3777777', debit: '3777777', closingCredit: '0' },
      '2026-02': { openingCredit: '0', credit: '3000000', debit: '3000000', closingCredit: '0' },
    });
    const latePostRes = await latePostRt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month },
      { actor: asUser(owner), orgId: safeOrgId, idempotencyKey: `hr-vy-pit-late-${randomUUID().slice(0, 8)}` },
    );
    expect(latePostRes.pack.kind).toBe('pit_annual_reconcile_pack');
    if (latePostRes.pack.kind === 'pit_annual_reconcile_pack') {
      expect(latePostRes.pack.totals.annualDelta).toBeNull();
      expect(latePostRes.pack.months.find((m) => m.month === '2026-01')!.delta).toBeNull();
    }
    expect(JSON.stringify(latePostRes)).not.toContain('777777');

    // Case 5c: Partial ledger failure (annual + 1 month throw PERIOD_TOO_LARGE) with solo prior-year opening balance.
    const partialLedgerRt = (() => {
      const shippedWithFinance = ['kernel', 'hr', 'finance'] as const;
      const partialStub = defineQuery({
        name: 'finance.ledger.period',
        input: zHouseholdS1aGet,
        access: ['owner', 'admin'],
        handler: async (_ctx, inp) => {
          if (inp.period === '2026' || inp.period === '2026-06') {
            throw new DomainError('PERIOD_TOO_LARGE', 400, 'Period too large');
          }
          const isJan = inp.period === '2026-01';
          return {
            trialBalance: {
              rows: [
                {
                  accountCode: '3335',
                  accountName: 'PIT payable',
                  parentCode: '333',
                  level: 2,
                  openingDebit: '0',
                  openingCredit: isJan ? '777777' : '0',
                  debit: isJan ? '3777777' : '0',
                  credit: isJan ? '3000000' : '0',
                  closingDebit: '0',
                  closingCredit: '0',
                },
              ],
            },
          };
        },
      });
      return new Runtime(createDb(appPool), {
        manifests: [kernelManifest.tables, hrManifest.tables],
        subjectVault: new SubjectVault(
          new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]).deriveKeys(SUBJECT_WRAP_INFO),
        ),
        readAuditKey: randomBytes(32),
      }).register({
        commands: [...buildKernelCommands({ shippedModules: shippedWithFinance }), ...hrCommands],
        queries: [
          ...kernelQueries({
            inboundDomain: null,
            apps: { shipped: shippedWithFinance, deployment: shippedWithFinance, entitlements: async () => ['full'] },
          }),
          ...hrQueries,
          partialStub,
        ],
      });
    })();
    const partialRes = await partialLedgerRt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month },
      { actor: asUser(owner), orgId: safeOrgId, idempotencyKey: `hr-vy-pit-part-${randomUUID().slice(0, 8)}` },
    );
    expect(partialRes.pack.kind).toBe('pit_annual_reconcile_pack');
    if (partialRes.pack.kind === 'pit_annual_reconcile_pack') {
      expect(partialRes.pack.glAvailable).toBe(false);
      expect(partialRes.pack.totals.gl3335OpeningCredit).toBeNull();
      expect(partialRes.pack.totals.gl3335AnnualCredit).toBeNull();
      expect(partialRes.pack.totals.annualDelta).toBeNull();
      expect(partialRes.pack.months.find((m) => m.month === '2026-01')!.gl3335Debit).toBeNull();
    }
    expect(JSON.stringify(partialRes)).not.toContain('777777');

    // Case 6: Multi-payer months (2026-01 & 2026-02 with 2 employees each) + solo December (543219.00),
    // so totalsSuppressed is false and glAvailable is true. Both posted-unpaid and unposted solo December
    // must null all 8 GL-derived totals and keep 543219 absent from the serialized result.
    const { orgId: soloDecOrgId } = await createOrg(rt, asUser(owner), 'Vy PIT Solo Dec Org');
    const soloDecEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [soloDecOrgId],
      )
    ).rows[0]!.id;
    const sdE1 = randomUUID();
    const sdE2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $3, 'PIT Solo Dec Emp A', 'active', $4),
         ($1, $5, $3, 'PIT Solo Dec Emp B', 'active', $4)`,
      [soloDecOrgId, sdE1, soloDecEntityId, owner, sdE2],
    );
    await seedFrozenRun(soloDecOrgId, soloDecEntityId, '2026-01', [
      { employeeId: sdE1, pit: '1111111.00' },
      { employeeId: sdE2, pit: '2222222.00' },
    ]);
    await seedFrozenRun(soloDecOrgId, soloDecEntityId, '2026-02', [
      { employeeId: sdE1, pit: '1000000.00' },
      { employeeId: sdE2, pit: '2000000.00' },
    ]);
    await seedFrozenRun(soloDecOrgId, soloDecEntityId, '2026-12', [
      { employeeId: sdE1, pit: '543219.00' },
    ]);

    const assertSoloDecProtected = (res: HrVyOpsDispatchResult) => {
      expect(res.pack.kind).toBe('pit_annual_reconcile_pack');
      if (res.pack.kind === 'pit_annual_reconcile_pack') {
        expect(res.pack.glAvailable).toBe(true);
        expect(res.pack.totalsSuppressed).toBe(false);
        expect(res.pack.totals.expectedTotalPit).toBe('6876552');
        expect(res.pack.totals.gl3335OpeningCredit).toBeNull();
        expect(res.pack.totals.gl3335OpeningDebit).toBeNull();
        expect(res.pack.totals.gl3335AnnualCredit).toBeNull();
        expect(res.pack.totals.gl3335AnnualDebit).toBeNull();
        expect(res.pack.totals.gl3335ClosingCredit).toBeNull();
        expect(res.pack.totals.gl3335ClosingDebit).toBeNull();
        expect(res.pack.totals.annualDelta).toBeNull();
        expect(res.pack.totals.unpaidRemaining).toBeNull();
        const dec = res.pack.months.find((m) => m.month === '2026-12')!;
        expect(dec.suppressed).toBe(true);
        expect(dec.gl3335Credit).toBeNull();
        expect(dec.gl3335Debit).toBeNull();
        expect(dec.delta).toBeNull();
      }
      expect(JSON.stringify(res)).not.toContain('543219');
    };

    // Case 6a: December posted but unpaid.
    const soloDecUnpaidRt = makeGlRuntime({
      '2026': { openingCredit: '0', credit: '6876552', debit: '6333333', closingCredit: '543219' },
      '2026-01': { openingCredit: '0', credit: '3333333', debit: '3333333', closingCredit: '0' },
      '2026-02': { openingCredit: '0', credit: '3000000', debit: '3000000', closingCredit: '0' },
      '2026-12': { openingCredit: '0', credit: '543219', debit: '0', closingCredit: '543219' },
    });
    const soloDecUnpaidRes = await soloDecUnpaidRt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month },
      { actor: asUser(owner), orgId: soloDecOrgId, idempotencyKey: `hr-vy-pit-sd1-${randomUUID().slice(0, 8)}` },
    );
    assertSoloDecProtected(soloDecUnpaidRes);

    // Case 6b: December unposted.
    const soloDecUnpostedRt = makeGlRuntime({
      '2026': { openingCredit: '0', credit: '6333333', debit: '6333333', closingCredit: '0' },
      '2026-01': { openingCredit: '0', credit: '3333333', debit: '3333333', closingCredit: '0' },
      '2026-02': { openingCredit: '0', credit: '3000000', debit: '3000000', closingCredit: '0' },
      '2026-12': { openingCredit: '0', credit: '0', debit: '0', closingCredit: '0' },
    });
    const soloDecUnpostedRes = await soloDecUnpostedRt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month },
      { actor: asUser(owner), orgId: soloDecOrgId, idempotencyKey: `hr-vy-pit-sd2-${randomUUID().slice(0, 8)}` },
    );
    assertSoloDecProtected(soloDecUnpostedRes);

    // Case 7..8f create their own owner identities to stay under the 5-org/24h per-user rate limit.
    const createCaseOrg = async (orgName: string) => {
      const caseOwner = await upsertIdentity(db, {
        issuer: 'hr-vy-pit',
        subject: `owner-${randomUUID()}`,
        email: `owner-${randomUUID().slice(0, 8)}@hr-vy.test`,
        name: null,
      });
      const { orgId: newOrgId } = await createOrg(rt, asUser(caseOwner), orgName);
      const newEntityId = (
        await adminPool.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
          [newOrgId],
        )
      ).rows[0]!.id;
      return { orgId: newOrgId, entityId: newEntityId, caseOwner };
    };

    // Case 7 (#14220): Snapshot consistency between PIT totals and contributor counts under READ COMMITTED.
    // Simulate a second contractor payout committing between computePitAnnualReconcile's read and
    // buildPitAnnualReconcilePack's single-CTE snapshot query. The pack must report the consistent
    // post-commit sum (1400000) for count = 2, never the stale pre-commit solo sum (500000) with count = 2.
    const { orgId: snapOrgId, entityId: snapEntityId, caseOwner: snapOwner } = await createCaseOrg('Vy PIT Snapshot Org');
    const snapCon1 = randomUUID();
    const snapCon2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor (org_id, id, legal_entity_id, display_name, residency_status, status, created_by)
       VALUES
         ($1, $2, $3, 'PIT Snap Con A', 'resident', 'active', $4),
         ($1, $5, $3, 'PIT Snap Con B', 'resident', 'active', $4)`,
      [snapOrgId, snapCon1, snapEntityId, owner, snapCon2],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor_payout
         (org_id, id, legal_entity_id, contractor_id, payout_month, payout_date, description,
          cost_function, gross_amount, pit_rate, pit_amount, net_amount, status, approved_by, approved_at, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-04', '2026-04-10'::date, 'Consulting A',
          'admin', 5000000, 0.1, 500000, 4500000, 'approved', $5, now(), $5)`,
      [snapOrgId, randomUUID(), snapEntityId, snapCon1, owner],
    );
    let injectedConcurrentPayout = false;
    const snapRt = (() => {
      const shippedWithFinance = ['kernel', 'hr', 'finance'] as const;
      const raceStub = defineQuery({
        name: 'finance.ledger.period',
        input: zHouseholdS1aGet,
        access: ['owner', 'admin'],
        handler: async (_ctx, inp) => {
          if (!injectedConcurrentPayout && inp.period === '2026') {
            injectedConcurrentPayout = true;
            await adminPool.query(
              `INSERT INTO ludy_hr.contractor_payout
                 (org_id, id, legal_entity_id, contractor_id, payout_month, payout_date, description,
                  cost_function, gross_amount, pit_rate, pit_amount, net_amount, status, approved_by, approved_at, created_by)
               VALUES
                 ($1, $2, $3, $4, '2026-04', '2026-04-20'::date, 'Consulting B',
                  'admin', 9000000, 0.1, 900000, 8100000, 'approved', $5, now(), $5)`,
              [snapOrgId, randomUUID(), snapEntityId, snapCon2, owner],
            );
          }
          const isApr = inp.period === '2026-04' || inp.period === '2026';
          return {
            trialBalance: {
              rows: [
                {
                  accountCode: '3335',
                  accountName: 'PIT payable',
                  parentCode: '333',
                  level: 2,
                  openingDebit: '0',
                  openingCredit: '0',
                  debit: isApr ? '1400000' : '0',
                  credit: isApr ? '1400000' : '0',
                  closingDebit: '0',
                  closingCredit: '0',
                },
              ],
            },
          };
        },
      });
      return new Runtime(createDb(appPool), {
        manifests: [kernelManifest.tables, hrManifest.tables],
        subjectVault: new SubjectVault(
          new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]).deriveKeys(SUBJECT_WRAP_INFO),
        ),
        readAuditKey: randomBytes(32),
      }).register({
        commands: [...buildKernelCommands({ shippedModules: shippedWithFinance }), ...hrCommands],
        queries: [
          ...kernelQueries({
            inboundDomain: null,
            apps: { shipped: shippedWithFinance, deployment: shippedWithFinance, entitlements: async () => ['full'] },
          }),
          ...hrQueries,
          raceStub,
        ],
      });
    })();
    const snapRes = await snapRt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month },
      { actor: asUser(snapOwner), orgId: snapOrgId, idempotencyKey: `hr-vy-pit-snap-${randomUUID().slice(0, 8)}` },
    );
    expect(injectedConcurrentPayout).toBe(true);
    expect(snapRes.pack.kind).toBe('pit_annual_reconcile_pack');
    if (snapRes.pack.kind === 'pit_annual_reconcile_pack') {
      expect(snapRes.pack.totalsSuppressed).toBe(false);
      expect(snapRes.pack.status).toBe('matched');
      expect(snapRes.pack.discrepancies.matchedMonths).toBe(1);
      expect(snapRes.pack.totals.contractorPitTotal).toBe('1400000');
      expect(snapRes.pack.totals.expectedTotalPit).toBe('1400000');
      expect(snapRes.pack.totals.annualDelta).toBe('0');
      const apr = snapRes.pack.months.find((m) => m.month === '2026-04')!;
      expect(apr.suppressed).toBe(false);
      expect(apr.contractorPit).toBe('1400000');
      expect(apr.expectedPit).toBe('1400000');
      expect(apr.delta).toBe('0');
      expect(apr.status).toBe('matched');
    }

    // Case 7b (#14220): Partial posting subset leak guard (2 approved contractors A=500k & B=900k,
    // only A posted to GL 3335 = 500k). Must null GL/delta fields while keeping mismatch status visible.
    const partialPostRt = makeGlRuntime({
      '2026': { openingCredit: '0', credit: '500000', debit: '500000', closingCredit: '0' },
      '2026-04': { openingCredit: '0', credit: '500000', debit: '500000', closingCredit: '0' },
    });
    const partialPostRes = await partialPostRt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month },
      { actor: asUser(snapOwner), orgId: snapOrgId, idempotencyKey: `hr-vy-pit-ppost-${randomUUID().slice(0, 8)}` },
    );
    expect(partialPostRes.pack.kind).toBe('pit_annual_reconcile_pack');
    if (partialPostRes.pack.kind === 'pit_annual_reconcile_pack') {
      expect(partialPostRes.pack.status).toBe('mismatch');
      expect(partialPostRes.pack.discrepancies.mismatchMonths).toBe(1);
      expect(partialPostRes.pack.totalsSuppressed).toBe(false);
      expect(partialPostRes.pack.totals.expectedTotalPit).toBe('1400000');
      expect(partialPostRes.pack.totals.gl3335AnnualCredit).toBeNull();
      expect(partialPostRes.pack.totals.gl3335AnnualDebit).toBeNull();
      expect(partialPostRes.pack.totals.annualDelta).toBeNull();
      expect(partialPostRes.pack.totals.unpaidRemaining).toBeNull();
      const apr = partialPostRes.pack.months.find((m) => m.month === '2026-04')!;
      expect(apr.status).toBe('mismatch');
      expect(apr.gl3335Credit).toBeNull();
      expect(apr.gl3335Debit).toBeNull();
      expect(apr.delta).toBeNull();
    }
    expect(JSON.stringify(partialPostRes)).not.toContain('500000');
    expect(JSON.stringify(partialPostRes)).not.toContain('900000');

    // Case 7c (#14220): Race with stale GL credit (A=500k already posted, B=900k commits between
    // computePitAnnualReconcile's read and buildPitAnnualReconcilePack's single-CTE snapshot).
    const { orgId: staleGlOrgId, entityId: staleGlEntityId, caseOwner: staleGlOwner } = await createCaseOrg('Vy PIT Stale GL Race Org');
    const sgCon1 = randomUUID();
    const sgCon2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor (org_id, id, legal_entity_id, display_name, residency_status, status, created_by)
       VALUES
         ($1, $2, $3, 'PIT SG Con A', 'resident', 'active', $4),
         ($1, $5, $3, 'PIT SG Con B', 'resident', 'active', $4)`,
      [staleGlOrgId, sgCon1, staleGlEntityId, owner, sgCon2],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor_payout
         (org_id, id, legal_entity_id, contractor_id, payout_month, payout_date, description,
          cost_function, gross_amount, pit_rate, pit_amount, net_amount, status, approved_by, approved_at, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-04', '2026-04-10'::date, 'Consulting A',
          'admin', 5000000, 0.1, 500000, 4500000, 'approved', $5, now(), $5)`,
      [staleGlOrgId, randomUUID(), staleGlEntityId, sgCon1, owner],
    );
    let injectedStaleRace = false;
    const staleGlRt = (() => {
      const shippedWithFinance = ['kernel', 'hr', 'finance'] as const;
      const staleRaceStub = defineQuery({
        name: 'finance.ledger.period',
        input: zHouseholdS1aGet,
        access: ['owner', 'admin'],
        handler: async (_ctx, inp) => {
          if (!injectedStaleRace && inp.period === '2026') {
            injectedStaleRace = true;
            await adminPool.query(
              `INSERT INTO ludy_hr.contractor_payout
                 (org_id, id, legal_entity_id, contractor_id, payout_month, payout_date, description,
                  cost_function, gross_amount, pit_rate, pit_amount, net_amount, status, approved_by, approved_at, created_by)
               VALUES
                 ($1, $2, $3, $4, '2026-04', '2026-04-20'::date, 'Consulting B',
                  'admin', 9000000, 0.1, 900000, 8100000, 'approved', $5, now(), $5)`,
              [staleGlOrgId, randomUUID(), staleGlEntityId, sgCon2, owner],
            );
          }
          const isApr = inp.period === '2026-04' || inp.period === '2026';
          return {
            trialBalance: {
              rows: [
                {
                  accountCode: '3335',
                  accountName: 'PIT payable',
                  parentCode: '333',
                  level: 2,
                  openingDebit: '0',
                  openingCredit: '0',
                  debit: isApr ? '500000' : '0',
                  credit: isApr ? '500000' : '0',
                  closingDebit: '0',
                  closingCredit: '0',
                },
              ],
            },
          };
        },
      });
      return new Runtime(createDb(appPool), {
        manifests: [kernelManifest.tables, hrManifest.tables],
        subjectVault: new SubjectVault(
          new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]).deriveKeys(SUBJECT_WRAP_INFO),
        ),
        readAuditKey: randomBytes(32),
      }).register({
        commands: [...buildKernelCommands({ shippedModules: shippedWithFinance }), ...hrCommands],
        queries: [
          ...kernelQueries({
            inboundDomain: null,
            apps: { shipped: shippedWithFinance, deployment: shippedWithFinance, entitlements: async () => ['full'] },
          }),
          ...hrQueries,
          staleRaceStub,
        ],
      });
    })();
    const staleGlRes = await staleGlRt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month },
      { actor: asUser(staleGlOwner), orgId: staleGlOrgId, idempotencyKey: `hr-vy-pit-sgrace-${randomUUID().slice(0, 8)}` },
    );
    expect(injectedStaleRace).toBe(true);
    expect(staleGlRes.pack.kind).toBe('pit_annual_reconcile_pack');
    if (staleGlRes.pack.kind === 'pit_annual_reconcile_pack') {
      expect(staleGlRes.pack.status).toBe('mismatch');
      expect(staleGlRes.pack.totals.expectedTotalPit).toBe('1400000');
      expect(staleGlRes.pack.totals.gl3335AnnualCredit).toBeNull();
      expect(staleGlRes.pack.totals.annualDelta).toBeNull();
      const apr = staleGlRes.pack.months.find((m) => m.month === '2026-04')!;
      expect(apr.gl3335Credit).toBeNull();
      expect(apr.delta).toBeNull();
    }
    expect(JSON.stringify(staleGlRes)).not.toContain('500000');
    expect(JSON.stringify(staleGlRes)).not.toContain('900000');

    // Case 7d (#14220): Stale annual GL credit (500k) while April monthly GL credit is up to date (1.4M).
    const staleAnnualRt = makeGlRuntime({
      '2026': { openingCredit: '0', credit: '500000', debit: '500000', closingCredit: '0' },
      '2026-04': { openingCredit: '0', credit: '1400000', debit: '1400000', closingCredit: '0' },
    });
    const staleAnnualRes = await staleAnnualRt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month },
      { actor: asUser(snapOwner), orgId: snapOrgId, idempotencyKey: `hr-vy-pit-sann-${randomUUID().slice(0, 8)}` },
    );
    expect(staleAnnualRes.pack.kind).toBe('pit_annual_reconcile_pack');
    if (staleAnnualRes.pack.kind === 'pit_annual_reconcile_pack') {
      expect(staleAnnualRes.pack.totals.expectedTotalPit).toBe('1400000');
      expect(staleAnnualRes.pack.totals.gl3335AnnualCredit).toBeNull();
      expect(staleAnnualRes.pack.totals.annualDelta).toBeNull();
      expect(staleAnnualRes.pack.months.find((m) => m.month === '2026-04')!.gl3335Credit).toBeNull();
    }
    expect(JSON.stringify(staleAnnualRes)).not.toContain('500000');
    expect(JSON.stringify(staleAnnualRes)).not.toContain('900000');

    // Case 7e (#14220): Partial debit/remittance subset (credit 1.4M matches, debit 500k only pays A).
    const partialDebitRt = makeGlRuntime({
      '2026': { openingCredit: '0', credit: '1400000', debit: '500000', closingCredit: '900000' },
      '2026-04': { openingCredit: '0', credit: '1400000', debit: '500000', closingCredit: '900000' },
    });
    const partialDebitRes = await partialDebitRt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month },
      { actor: asUser(snapOwner), orgId: snapOrgId, idempotencyKey: `hr-vy-pit-pdeb-${randomUUID().slice(0, 8)}` },
    );
    expect(partialDebitRes.pack.kind).toBe('pit_annual_reconcile_pack');
    if (partialDebitRes.pack.kind === 'pit_annual_reconcile_pack') {
      expect(partialDebitRes.pack.status).toBe('partial_payment');
      expect(partialDebitRes.pack.totals.gl3335AnnualCredit).toBe('1400000');
      expect(partialDebitRes.pack.totals.gl3335AnnualDebit).toBeNull();
      expect(partialDebitRes.pack.totals.gl3335ClosingCredit).toBeNull();
      expect(partialDebitRes.pack.totals.gl3335ClosingDebit).toBeNull();
      expect(partialDebitRes.pack.totals.unpaidRemaining).toBeNull();
      expect(partialDebitRes.pack.months.find((m) => m.month === '2026-04')!.gl3335Debit).toBeNull();
    }
    expect(JSON.stringify(partialDebitRes)).not.toContain('500000');
    expect(JSON.stringify(partialDebitRes)).not.toContain('900000');

    // Case 7f (#14220): Debit against an unposted month (credit 0, debit 500k) must suppress debit,
    // closing balances, and unpaidRemaining so neither A (500k) nor B (900k) leaks.
    const unpostedDebitRt = makeGlRuntime({
      '2026': { openingCredit: '0', credit: '0', debit: '500000', closingCredit: '0' },
      '2026-04': { openingCredit: '0', credit: '0', debit: '500000', closingCredit: '0' },
    });
    const unpostedDebitRes = await unpostedDebitRt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month },
      { actor: asUser(snapOwner), orgId: snapOrgId, idempotencyKey: `hr-vy-pit-udeb-${randomUUID().slice(0, 8)}` },
    );
    expect(unpostedDebitRes.pack.kind).toBe('pit_annual_reconcile_pack');
    if (unpostedDebitRes.pack.kind === 'pit_annual_reconcile_pack') {
      expect(unpostedDebitRes.pack.status).toBe('mismatch');
      expect(unpostedDebitRes.pack.totals.gl3335AnnualDebit).toBeNull();
      expect(unpostedDebitRes.pack.totals.gl3335ClosingCredit).toBeNull();
      expect(unpostedDebitRes.pack.totals.unpaidRemaining).toBeNull();
      expect(unpostedDebitRes.pack.months.find((m) => m.month === '2026-04')!.gl3335Debit).toBeNull();
    }
    expect(JSON.stringify(unpostedDebitRes)).not.toContain('500000');
    expect(JSON.stringify(unpostedDebitRes)).not.toContain('900000');

    // Case 7g (#14220): Normal next-month remittance (accrued in M01, full debit in M02) keeps
    // annual debit/closing/unpaid and M02 debit visible.
    const { orgId: normRemitOrgId, entityId: normRemitEntityId, caseOwner: normRemitOwner } = await createCaseOrg('Vy PIT Next-Month Remit Org');
    const nrE1 = randomUUID();
    const nrE2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $3, 'PIT NR Emp A', 'active', $4),
         ($1, $5, $3, 'PIT NR Emp B', 'active', $4)`,
      [normRemitOrgId, nrE1, normRemitEntityId, owner, nrE2],
    );
    await seedFrozenRun(normRemitOrgId, normRemitEntityId, '2026-01', [
      { employeeId: nrE1, pit: '1000000.00' },
      { employeeId: nrE2, pit: '2000000.00' },
    ]);
    const normRemitRt = makeGlRuntime({
      '2026': { openingCredit: '0', credit: '3000000', debit: '3000000', closingCredit: '0' },
      '2026-01': { openingCredit: '0', credit: '3000000', debit: '0', closingCredit: '3000000' },
      '2026-02': { openingCredit: '3000000', credit: '0', debit: '3000000', closingCredit: '0' },
    });
    const normRemitRes = await normRemitRt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month },
      { actor: asUser(normRemitOwner), orgId: normRemitOrgId, idempotencyKey: `hr-vy-pit-nrem-${randomUUID().slice(0, 8)}` },
    );
    expect(normRemitRes.pack.kind).toBe('pit_annual_reconcile_pack');
    if (normRemitRes.pack.kind === 'pit_annual_reconcile_pack') {
      expect(normRemitRes.pack.status).toBe('matched');
      expect(normRemitRes.pack.totals.gl3335AnnualCredit).toBe('3000000');
      expect(normRemitRes.pack.totals.gl3335AnnualDebit).toBe('3000000');
      expect(normRemitRes.pack.totals.gl3335ClosingCredit).toBe('0');
      expect(normRemitRes.pack.totals.unpaidRemaining).toBe('0');
      expect(normRemitRes.pack.months.find((m) => m.month === '2026-01')!.gl3335Debit).toBeNull();
      expect(normRemitRes.pack.months.find((m) => m.month === '2026-02')!.gl3335Debit).toBe('3000000');
    }

    // Case 7h (#14220): Split remittance across months (credit 1.4M in M04, debit 500k in M04 +
    // debit 900k in M05) must null gl3335Debit on EVERY month row and annual debit/closing/unpaid.
    const splitRemitRt = makeGlRuntime({
      '2026': { openingCredit: '0', credit: '1400000', debit: '1400000', closingCredit: '0' },
      '2026-04': { openingCredit: '0', credit: '1400000', debit: '500000', closingCredit: '900000' },
      '2026-05': { openingCredit: '900000', credit: '0', debit: '900000', closingCredit: '0' },
    });
    const splitRemitRes = await splitRemitRt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month },
      { actor: asUser(snapOwner), orgId: snapOrgId, idempotencyKey: `hr-vy-pit-split-${randomUUID().slice(0, 8)}` },
    );
    expect(splitRemitRes.pack.kind).toBe('pit_annual_reconcile_pack');
    if (splitRemitRes.pack.kind === 'pit_annual_reconcile_pack') {
      expect(splitRemitRes.pack.totals.gl3335AnnualDebit).toBeNull();
      expect(splitRemitRes.pack.totals.gl3335ClosingCredit).toBeNull();
      expect(splitRemitRes.pack.totals.unpaidRemaining).toBeNull();
      expect(splitRemitRes.pack.months.find((m) => m.month === '2026-04')!.gl3335Debit).toBeNull();
      expect(splitRemitRes.pack.months.find((m) => m.month === '2026-05')!.gl3335Debit).toBeNull();
    }
    expect(JSON.stringify(splitRemitRes)).not.toContain('500000');
    expect(JSON.stringify(splitRemitRes)).not.toContain('900000');

    // Case 8 (#14220): All-prior-year opening GL 3335 guard.
    // A solo unpaid cohort in year - 2 (2024-06) with empty year - 1 (2025) must still suppress
    // all 8 GL-derived totals and monthly GL columns in 2026.
    const { orgId: y2OrgId, entityId: y2EntityId, caseOwner: y2Owner } = await createCaseOrg('Vy PIT Year-2 Solo Org');
    const y2E1 = randomUUID();
    const y2E2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $3, 'PIT Y2 Emp A', 'active', $4),
         ($1, $5, $3, 'PIT Y2 Emp B', 'active', $4)`,
      [y2OrgId, y2E1, y2EntityId, owner, y2E2],
    );
    await seedFrozenRun(y2OrgId, y2EntityId, '2024-06', [{ employeeId: y2E1, pit: '888888.00' }]);
    await seedFrozenRun(y2OrgId, y2EntityId, '2026-01', [
      { employeeId: y2E1, pit: '1000000.00' },
      { employeeId: y2E2, pit: '2000000.00' },
    ]);
    await seedFrozenRun(y2OrgId, y2EntityId, '2026-02', [
      { employeeId: y2E1, pit: '1200000.00' },
      { employeeId: y2E2, pit: '1800000.00' },
    ]);
    const y2Rt = makeGlRuntime({
      '2026': { openingCredit: '888888', credit: '6000000', debit: '6888888', closingCredit: '0' },
      '2026-01': { openingCredit: '888888', credit: '3000000', debit: '3888888', closingCredit: '0' },
      '2026-02': { openingCredit: '0', credit: '3000000', debit: '3000000', closingCredit: '0' },
    });
    const y2Res = await y2Rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month },
      { actor: asUser(y2Owner), orgId: y2OrgId, idempotencyKey: `hr-vy-pit-y2-${randomUUID().slice(0, 8)}` },
    );
    expect(y2Res.pack.kind).toBe('pit_annual_reconcile_pack');
    if (y2Res.pack.kind === 'pit_annual_reconcile_pack') {
      expect(y2Res.pack.glAvailable).toBe(true);
      expect(y2Res.pack.totalsSuppressed).toBe(false);
      expect(y2Res.pack.totals.expectedTotalPit).toBe('6000000');
      expect(y2Res.pack.totals.gl3335OpeningCredit).toBeNull();
      expect(y2Res.pack.totals.gl3335OpeningDebit).toBeNull();
      expect(y2Res.pack.totals.gl3335AnnualCredit).toBeNull();
      expect(y2Res.pack.totals.gl3335AnnualDebit).toBeNull();
      expect(y2Res.pack.totals.gl3335ClosingCredit).toBeNull();
      expect(y2Res.pack.totals.gl3335ClosingDebit).toBeNull();
      expect(y2Res.pack.totals.annualDelta).toBeNull();
      expect(y2Res.pack.totals.unpaidRemaining).toBeNull();
      expect(y2Res.pack.months.find((m) => m.month === '2026-01')!.gl3335Debit).toBeNull();
    }
    expect(JSON.stringify(y2Res)).not.toContain('888888');

    // Case 8b (#14220): Non-zero opening GL 3335 balance with zero prior HR entries must also suppress.
    const { orgId: unprovOrgId, entityId: unprovEntityId, caseOwner: unprovOwner } = await createCaseOrg('Vy PIT Unproven Opening Org');
    const upE1 = randomUUID();
    const upE2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $3, 'PIT UP Emp A', 'active', $4),
         ($1, $5, $3, 'PIT UP Emp B', 'active', $4)`,
      [unprovOrgId, upE1, unprovEntityId, owner, upE2],
    );
    await seedFrozenRun(unprovOrgId, unprovEntityId, '2026-01', [
      { employeeId: upE1, pit: '1000000.00' },
      { employeeId: upE2, pit: '2000000.00' },
    ]);
    const unprovRt = makeGlRuntime({
      '2026': { openingCredit: '444444', credit: '3000000', debit: '3444444', closingCredit: '0' },
      '2026-01': { openingCredit: '444444', credit: '3000000', debit: '3444444', closingCredit: '0' },
    });
    const unprovRes = await unprovRt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month },
      { actor: asUser(unprovOwner), orgId: unprovOrgId, idempotencyKey: `hr-vy-pit-up-${randomUUID().slice(0, 8)}` },
    );
    expect(unprovRes.pack.kind).toBe('pit_annual_reconcile_pack');
    if (unprovRes.pack.kind === 'pit_annual_reconcile_pack') {
      expect(unprovRes.pack.totals.expectedTotalPit).toBe('3000000');
      expect(unprovRes.pack.totals.gl3335OpeningCredit).toBeNull();
      expect(unprovRes.pack.totals.gl3335OpeningDebit).toBeNull();
      expect(unprovRes.pack.totals.gl3335AnnualCredit).toBeNull();
      expect(unprovRes.pack.totals.gl3335AnnualDebit).toBeNull();
      expect(unprovRes.pack.totals.gl3335ClosingCredit).toBeNull();
      expect(unprovRes.pack.totals.gl3335ClosingDebit).toBeNull();
      expect(unprovRes.pack.totals.annualDelta).toBeNull();
      expect(unprovRes.pack.totals.unpaidRemaining).toBeNull();
      expect(unprovRes.pack.months.find((m) => m.month === '2026-01')!.gl3335Debit).toBeNull();
    }
    expect(JSON.stringify(unprovRes)).not.toContain('444444');

    // Case 8c (#14220): Safe year - 2 cohort (>= 2 contributors, empty year - 1) keeps opening GL visible.
    const { orgId: y2SafeOrgId, entityId: y2SafeEntityId, caseOwner: y2SafeOwner } = await createCaseOrg('Vy PIT Year-2 Safe Org');
    const ysE1 = randomUUID();
    const ysE2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $3, 'PIT Y2S Emp A', 'active', $4),
         ($1, $5, $3, 'PIT Y2S Emp B', 'active', $4)`,
      [y2SafeOrgId, ysE1, y2SafeEntityId, owner, ysE2],
    );
    await seedFrozenRun(y2SafeOrgId, y2SafeEntityId, '2024-06', [
      { employeeId: ysE1, pit: '500000.00' },
      { employeeId: ysE2, pit: '600000.00' },
    ]);
    await seedFrozenRun(y2SafeOrgId, y2SafeEntityId, '2026-01', [
      { employeeId: ysE1, pit: '1000000.00' },
      { employeeId: ysE2, pit: '2000000.00' },
    ]);
    const y2SafeRt = makeGlRuntime({
      '2026': { openingCredit: '1100000', credit: '3000000', debit: '4100000', closingCredit: '0' },
      '2026-01': { openingCredit: '1100000', credit: '3000000', debit: '4100000', closingCredit: '0' },
    });
    const y2SafeRes = await y2SafeRt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month },
      { actor: asUser(y2SafeOwner), orgId: y2SafeOrgId, idempotencyKey: `hr-vy-pit-y2s-${randomUUID().slice(0, 8)}` },
    );
    expect(y2SafeRes.pack.kind).toBe('pit_annual_reconcile_pack');
    if (y2SafeRes.pack.kind === 'pit_annual_reconcile_pack') {
      expect(y2SafeRes.pack.glAvailable).toBe(true);
      expect(y2SafeRes.pack.totalsSuppressed).toBe(false);
      expect(y2SafeRes.pack.totals.gl3335OpeningCredit).toBe('1100000');
      expect(y2SafeRes.pack.totals.gl3335AnnualCredit).toBe('3000000');
      expect(y2SafeRes.pack.totals.gl3335AnnualDebit).toBe('4100000');
    }

    // Case 8d (#14220): Partial settlement of opening balance in current year (2024 A=500k + B=600k,
    // 2026 credit=3M, debit=3.5M leaves closingCredit=600k = B). Must suppress debit/closing/unpaid.
    const y2PartialArrearsRt = makeGlRuntime({
      '2026': { openingCredit: '1100000', credit: '3000000', debit: '3500000', closingCredit: '600000' },
      '2026-01': { openingCredit: '1100000', credit: '3000000', debit: '3500000', closingCredit: '600000' },
    });
    const y2PartialArrearsRes = await y2PartialArrearsRt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month },
      { actor: asUser(y2SafeOwner), orgId: y2SafeOrgId, idempotencyKey: `hr-vy-pit-y2pa-${randomUUID().slice(0, 8)}` },
    );
    expect(y2PartialArrearsRes.pack.kind).toBe('pit_annual_reconcile_pack');
    if (y2PartialArrearsRes.pack.kind === 'pit_annual_reconcile_pack') {
      expect(y2PartialArrearsRes.pack.totals.gl3335AnnualDebit).toBeNull();
      expect(y2PartialArrearsRes.pack.totals.gl3335ClosingCredit).toBeNull();
      expect(y2PartialArrearsRes.pack.totals.unpaidRemaining).toBeNull();
      expect(y2PartialArrearsRes.pack.months.find((m) => m.month === '2026-01')!.gl3335Debit).toBeNull();
    }
    expect(JSON.stringify(y2PartialArrearsRes)).not.toContain('600000');
    expect(JSON.stringify(y2PartialArrearsRes)).not.toContain('3500000');

    // Case 8e (#14220): Pre-2026 partial opening balance (2024 A=500k + B=600k, only 600k carried into 2026).
    const y2PartialOpenRt = makeGlRuntime({
      '2026': { openingCredit: '600000', credit: '3000000', debit: '3600000', closingCredit: '0' },
      '2026-01': { openingCredit: '600000', credit: '3000000', debit: '3600000', closingCredit: '0' },
    });
    const y2PartialOpenRes = await y2PartialOpenRt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month },
      { actor: asUser(y2SafeOwner), orgId: y2SafeOrgId, idempotencyKey: `hr-vy-pit-y2po-${randomUUID().slice(0, 8)}` },
    );
    expect(y2PartialOpenRes.pack.kind).toBe('pit_annual_reconcile_pack');
    if (y2PartialOpenRes.pack.kind === 'pit_annual_reconcile_pack') {
      expect(y2PartialOpenRes.pack.totals.gl3335OpeningCredit).toBeNull();
      expect(y2PartialOpenRes.pack.totals.gl3335AnnualDebit).toBeNull();
      expect(y2PartialOpenRes.pack.totals.gl3335ClosingCredit).toBeNull();
      expect(y2PartialOpenRes.pack.months.find((m) => m.month === '2026-01')!.gl3335Debit).toBeNull();
    }
    expect(JSON.stringify(y2PartialOpenRes)).not.toContain('600000');

    // Case 8f (#14220): Full 2025 (12 safe months, 3M each) with only December 3M carried into 2026,
    // and full 2026 (12 safe months, 3M each) with December 3M unpaid until Jan 2027. Routine
    // year-end December carryover must remain visible.
    const { orgId: fullYrOrgId, entityId: fullYrEntityId, caseOwner: fullYrOwner } = await createCaseOrg('Vy PIT Full Year Carryover Org');
    const fyE1 = randomUUID();
    const fyE2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $3, 'PIT FY Emp A', 'active', $4),
         ($1, $5, $3, 'PIT FY Emp B', 'active', $4)`,
      [fullYrOrgId, fyE1, fullYrEntityId, owner, fyE2],
    );
    for (let m = 1; m <= 12; m += 1) {
      const mm = String(m).padStart(2, '0');
      await seedFrozenRun(fullYrOrgId, fullYrEntityId, `2025-${mm}`, [
        { employeeId: fyE1, pit: '1000000.00' },
        { employeeId: fyE2, pit: '2000000.00' },
      ]);
      await seedFrozenRun(fullYrOrgId, fullYrEntityId, `2026-${mm}`, [
        { employeeId: fyE1, pit: '1000000.00' },
        { employeeId: fyE2, pit: '2000000.00' },
      ]);
    }
    const fullYrLedger: Record<string, { openingCredit: string; debit: string; credit: string; closingCredit: string }> = {
      '2026': { openingCredit: '3000000', credit: '36000000', debit: '36000000', closingCredit: '3000000' },
    };
    for (let m = 1; m <= 12; m += 1) {
      const mm = String(m).padStart(2, '0');
      fullYrLedger[`2026-${mm}`] = { openingCredit: '3000000', credit: '3000000', debit: '3000000', closingCredit: '3000000' };
    }
    const fullYrRt = makeGlRuntime(fullYrLedger);
    const fullYrRes = await fullYrRt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'pit_annual_reconcile_pack', month },
      { actor: asUser(fullYrOwner), orgId: fullYrOrgId, idempotencyKey: `hr-vy-pit-fy-${randomUUID().slice(0, 8)}` },
    );
    expect(fullYrRes.pack.kind).toBe('pit_annual_reconcile_pack');
    if (fullYrRes.pack.kind === 'pit_annual_reconcile_pack') {
      expect(fullYrRes.pack.glAvailable).toBe(true);
      expect(fullYrRes.pack.status).toBe('matched');
      expect(fullYrRes.pack.totals.gl3335OpeningCredit).toBe('3000000');
      expect(fullYrRes.pack.totals.gl3335AnnualCredit).toBe('36000000');
      expect(fullYrRes.pack.totals.gl3335AnnualDebit).toBe('36000000');
      expect(fullYrRes.pack.totals.gl3335ClosingCredit).toBe('3000000');
      expect(fullYrRes.pack.totals.unpaidRemaining).toBe('0');
      expect(fullYrRes.pack.months.find((m) => m.month === '2026-01')!.gl3335Debit).toBe('3000000');
      expect(fullYrRes.pack.months.find((m) => m.month === '2026-12')!.gl3335Debit).toBe('3000000');
    }
  });

  it('supports PDPL-safe payroll_budget_and_dept_cost_pack with complementary suppression and safe task staging (#14246)', async () => {
    const db = createDb(appPool);
    const owner = await upsertIdentity(db, {
      issuer: 'hr-vy-14246',
      subject: `owner-${randomUUID()}`,
      email: `owner-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });
    const admin = await upsertIdentity(db, {
      issuer: 'hr-vy-14246',
      subject: `admin-${randomUUID()}`,
      email: `admin-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });
    const member = await upsertIdentity(db, {
      issuer: 'hr-vy-14246',
      subject: `member-${randomUUID()}`,
      email: `member-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });

    const createBudgetCaseOrg = async (name: string) => {
      const caseOwner = await upsertIdentity(db, {
        issuer: 'hr-vy-14246',
        subject: `case-owner-${randomUUID()}`,
        email: `case-owner-${randomUUID().slice(0, 8)}@hr-vy.test`,
        name: null,
      });
      const { orgId } = await createOrg(rt, asUser(caseOwner), name);
      await adminPool.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin')
         ON CONFLICT DO NOTHING`,
        [orgId, owner],
      );
      const entityId = (
        await adminPool.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
          [orgId],
        )
      ).rows[0]!.id;
      return { orgId, entityId };
    };

    const seedLockedRunWithLines = async (
      targetOrg: string,
      targetEntity: string,
      runMonth: string,
      lines: Array<{
        employeeId: string;
        employmentId: string;
        gross: string;
        employerInsurance: string;
        unionFee: string;
        employerCost: string;
      }>,
    ) => {
      const runId = randomUUID();
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_run (org_id, id, legal_entity_id, month, status, working_days, created_by)
         VALUES ($1, $2, $3, $4, 'draft', 22, $5)`,
        [targetOrg, runId, targetEntity, runMonth, owner],
      );
      for (const l of lines) {
        await adminPool.query(
          `INSERT INTO ludy_hr.payroll_line
             (org_id, id, legal_entity_id, run_id, employee_id, employment_id, kind, status,
              gross, employee_insurance, employer_insurance, union_fee,
              taxable_income, pit, net, employer_cost, created_by)
           VALUES
             ($1, $2, $3, $4, $5, $6, 'pay', 'calculated',
              $7::numeric(20,2), 0.00, $8::numeric(20,2), $9::numeric(20,2),
              0.00, 0.00, $7::numeric(20,2), $10::numeric(20,2), $11)`,
          [
            targetOrg,
            randomUUID(),
            targetEntity,
            runId,
            l.employeeId,
            l.employmentId,
            l.gross,
            l.employerInsurance,
            l.unionFee,
            l.employerCost,
            owner,
          ],
        );
      }
      await adminPool.query(
        `UPDATE ludy_hr.payroll_run
         SET status = 'approved', approved_by = $3, approved_at = now(), approval = '{}'::jsonb
         WHERE org_id = $1 AND id = $2`,
        [targetOrg, runId, owner],
      );
    };

    const month = '2026-10';

    // Case 1: Safe 2-department / 2-function org (2 employees each in admin/642 and sales/641)
    // + generic zero-count admin task staging. Security denials (member/agent/MCP/cross-org)
    // are enforced by the shared assertHrVyOpsHumanManager gate and invariant suite
    // apps/kernel/test/invariant/hr-vy-ops-dispatch-pdpl.db.test.ts.
    const { orgId: safeOrg, entityId: safeEntity } = await createBudgetCaseOrg('Vy Budget Safe Org');
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member')`,
      [safeOrg, admin, member],
    );

    const deptAdmin = randomUUID();
    const deptSales = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES
         ($1, $2, $3, 'Secret Admin Dept', 'ADM', 'admin', $4),
         ($1, $5, $3, 'Secret Sales Dept', 'SLS', 'sales', $4)`,
      [safeOrg, deptAdmin, safeEntity, owner, deptSales],
    );

    const empIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const emplIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const secretNames = ['Budget Alice Synthetic', 'Budget Bob Synthetic', 'Budget Carol Synthetic', 'Budget Dave Synthetic'];
    for (let i = 0; i < 4; i += 1) {
      const deptId = i < 2 ? deptAdmin : deptSales;
      const fn = i < 2 ? 'admin' : 'sales';
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, department_id, display_name, status, created_by)
         VALUES ($1, $2, $3, $4, $5, 'active', $6)`,
        [safeOrg, empIds[i]!, safeEntity, deptId, secretNames[i]!, owner],
      );
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employment
           (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, pay_function, created_by)
         VALUES ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', 20000000, $5, $6)`,
        [safeOrg, emplIds[i]!, safeEntity, empIds[i]!, fn, owner],
      );
    }

    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_budget_plan
         (org_id, id, legal_entity_id, fiscal_year, period_month, scope_type, payroll_cap_vnd, employer_burden_included, status, created_by)
       VALUES ($1, $2, $3, 2026, $4, 'org', 100000000.00, true, 'active', $5)`,
      [safeOrg, randomUUID(), safeEntity, month, owner],
    );

    await seedLockedRunWithLines(safeOrg, safeEntity, month, [
      { employeeId: empIds[0]!, employmentId: emplIds[0]!, gross: '20000000.00', employerInsurance: '4000000.00', unionFee: '400000.00', employerCost: '24400000.00' },
      { employeeId: empIds[1]!, employmentId: emplIds[1]!, gross: '20000000.00', employerInsurance: '4000000.00', unionFee: '400000.00', employerCost: '24400000.00' },
      { employeeId: empIds[2]!, employmentId: emplIds[2]!, gross: '25000000.00', employerInsurance: '5000000.00', unionFee: '500000.00', employerCost: '30500000.00' },
      { employeeId: empIds[3]!, employmentId: emplIds[3]!, gross: '25000000.00', employerInsurance: '5000000.00', unionFee: '500000.00', employerCost: '30500000.00' },
    ]);

    const readiness = await rt.query<HrVyOpsReadinessResult>(
      HR_VY_OPS_READINESS_QUERY,
      {},
      { actor: asUser(owner), orgId: safeOrg },
    );
    expect(readiness.supportedPacks).toContain('payroll_budget_and_dept_cost_pack');
    expect(readiness.supportedPacks).toContain('contractors_and_recruiting_pipeline_pack');
    expect(readiness.supportedPacks).toContain('offboarding_expenses_and_commission_pack');
    expect(readiness.supportedPacks).toContain('certificates_and_discipline_compliance_pack');
    expect(readiness.supportedPacks).toHaveLength(12);

    const safeRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_budget_and_dept_cost_pack', month, stageTasks: true, language: 'vi' },
      { actor: asUser(admin), orgId: safeOrg, idempotencyKey: `hr-vy-bc-safe-${randomUUID().slice(0, 8)}` },
    );
    expect(safeRes.pack.kind).toBe('payroll_budget_and_dept_cost_pack');
    expect(safeRes.autoApproved).toBe(0);
    expect(safeRes.autoTerminated).toBe(0);
    expect(safeRes.outboundSendsCreated).toBe(0);
    expect(safeRes.requiresHumanApproval).toBe(true);
    if (safeRes.pack.kind === 'payroll_budget_and_dept_cost_pack') {
      expect(safeRes.pack.budgetAvailable).toBe(true);
      expect(safeRes.pack.budgetTotalsSuppressed).toBe(false);
      expect(safeRes.pack.budgetOrg.status).toBe('over_budget');
      expect(safeRes.pack.budgetOrg.actualPayroll).toBe('109800000');
      expect(safeRes.pack.budgetOrg.varianceVsActual).toBe('-9800000');
      expect(safeRes.pack.deptCost.totalsSuppressed).toBe(false);
      expect(safeRes.pack.deptCost.employerCost).toBe('109800000');
      expect(safeRes.pack.deptCost.accountAllocations).toHaveLength(2);
      const adminAlloc = safeRes.pack.deptCost.accountAllocations.find((a) => a.payFunction === 'admin');
      const salesAlloc = safeRes.pack.deptCost.accountAllocations.find((a) => a.payFunction === 'sales');
      expect(adminAlloc).toMatchObject({ accountCode: 'TT133: 6422 / TT99: 6421', employeeCount: 2, suppressed: false, totalPersonnelCost: '48800000' });
      expect(salesAlloc).toMatchObject({ accountCode: 'TT133: 6421 / TT99: 6411', employeeCount: 2, suppressed: false, totalPersonnelCost: '61000000' });
      expect(safeRes.pack.budgetDepartments).toHaveLength(2);
      expect(safeRes.pack.budgetDepartments.every((d) => !d.suppressed)).toBe(true);
    }
    expect(safeRes.stagedTaskIds).toHaveLength(1);
    const taskRow = (
      await adminPool.query<{ title: string; description: string }>(
        `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 AND id = $2`,
        [safeOrg, safeRes.stagedTaskIds[0]!],
      )
    ).rows[0]!;
    expect(taskRow.title).not.toMatch(/109800000|9800000|Secret|Budget Alice/);
    expect(taskRow.description).not.toMatch(/109800000|9800000|Secret|Budget Alice/);

    const safeJson = JSON.stringify(safeRes);
    for (const secret of [...secretNames, 'Secret Admin Dept', 'Secret Sales Dept', ...empIds, deptAdmin, deptSales]) {
      expect(safeJson).not.toContain(secret);
    }

    // Pre-2026 month with an active 2025 employment gracefully degrades to budgetAvailable: false
    const { orgId: preOrg, entityId: preEntity } = await createBudgetCaseOrg('Vy Budget Pre2026 Org');
    const preEmp = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES ($1, $2, $3, 'Pre2026 Synthetic', 'active', $4)`,
      [preOrg, preEmp, preEntity, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, pay_function, created_by)
       VALUES ($1, $2, $3, $4, '2025-01-01'::date, 'indefinite', 'I', 20000000, 'admin', $5)`,
      [preOrg, randomUUID(), preEntity, preEmp, owner],
    );
    const pre2026 = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_budget_and_dept_cost_pack', month: '2025-12' },
      { actor: asUser(owner), orgId: preOrg, idempotencyKey: `hr-vy-bc-pre-${randomUUID().slice(0, 8)}` },
    );
    if (pre2026.pack.kind === 'payroll_budget_and_dept_cost_pack') {
      expect(pre2026.pack.budgetAvailable).toBe(false);
    }

    // Case 2: >= 2 directly masked departments where only 1 has non-zero pay -> MUST also mask the
    // visible 2-person department so orgTotal - visible never isolates the solo paid employee.
    const { orgId: compOrg, entityId: compEntity } = await createBudgetCaseOrg('Vy Budget Complementary Org');
    const cDeptPaid = randomUUID();
    const cDeptZero = randomUUID();
    const cDeptBig = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES
         ($1, $2, $3, 'Solo Paid Dept', 'SP', 'sales', $4),
         ($1, $5, $3, 'Solo Zero Dept', 'SZ', 'admin', $4),
         ($1, $6, $3, 'Team Dept', 'TM', 'admin', $4)`,
      [compOrg, cDeptPaid, compEntity, owner, cDeptZero, cDeptBig],
    );
    const cEmpPaid = randomUUID();
    const cEmpZero = randomUUID();
    const cEmpBig1 = randomUUID();
    const cEmpBig2 = randomUUID();
    const cEmplPaid = randomUUID();
    const cEmplZero = randomUUID();
    const cEmplBig1 = randomUUID();
    const cEmplBig2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, department_id, display_name, status, created_by)
       VALUES
         ($1, $2, $3, $4, 'Solo Paid Name', 'active', $5),
         ($1, $6, $3, $7, 'Solo Zero Name', 'active', $5),
         ($1, $8, $3, $9, 'Team One Name', 'active', $5),
         ($1, $10, $3, $9, 'Team Two Name', 'active', $5)`,
      [compOrg, cEmpPaid, compEntity, cDeptPaid, owner, cEmpZero, cDeptZero, cEmpBig1, cDeptBig, cEmpBig2],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, pay_function, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', 31234567, 'sales', $5),
         ($1, $6, $3, $7, '2026-01-01'::date, 'indefinite', 'I', 0, 'admin', $5),
         ($1, $8, $3, $9, '2026-01-01'::date, 'indefinite', 'I', 20000000, 'admin', $5),
         ($1, $10, $3, $11, '2026-01-01'::date, 'indefinite', 'I', 20000000, 'admin', $5)`,
      [compOrg, cEmplPaid, compEntity, cEmpPaid, owner, cEmplZero, cEmpZero, cEmplBig1, cEmpBig1, cEmplBig2, cEmpBig2],
    );
    await seedLockedRunWithLines(compOrg, compEntity, month, [
      { employeeId: cEmpPaid, employmentId: cEmplPaid, gross: '31234567.00', employerInsurance: '0.00', unionFee: '0.00', employerCost: '31234567.00' },
      { employeeId: cEmpZero, employmentId: cEmplZero, gross: '0.00', employerInsurance: '0.00', unionFee: '0.00', employerCost: '0.00' },
      { employeeId: cEmpBig1, employmentId: cEmplBig1, gross: '20000000.00', employerInsurance: '0.00', unionFee: '0.00', employerCost: '20000000.00' },
      { employeeId: cEmpBig2, employmentId: cEmplBig2, gross: '20000000.00', employerInsurance: '0.00', unionFee: '0.00', employerCost: '20000000.00' },
    ]);
    // Also add 1 approved staff expense claim (settlement_month omitted so staff_expense_claim_settlement_ck passes).
    await adminPool.query(
      `INSERT INTO ludy_hr.staff_expense_claim
         (org_id, id, legal_entity_id, employee_id, department_id, category, expense_on, amount, status, created_by)
       VALUES ($1, $2, $3, $4, $5, 'transport_grab', '2026-10-15'::date, 4567890.00, 'approved', $6)`,
      [compOrg, randomUUID(), compEntity, cEmpBig1, cDeptBig, owner],
    );
    // Also add 1 live committed job offer to test committedOffersSuppressed
    const candId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.candidate (org_id, id, legal_entity_id, source, display_name, stage, created_by)
       VALUES ($1, $2, $3, 'direct', 'Solo Offer Candidate', 'offer', $4)`,
      [compOrg, candId, compEntity, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.job_offer (org_id, id, legal_entity_id, candidate_id, job_title, offered_base_wage, start_on, status, created_by)
       VALUES ($1, $2, $3, $4, 'Engineer', 28765432.00, '2026-10-20'::date, 'accepted', $5)`,
      [compOrg, randomUUID(), compEntity, candId, owner],
    );

    const compRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_budget_and_dept_cost_pack', month },
      { actor: asUser(owner), orgId: compOrg, idempotencyKey: `hr-vy-bc-comp-${randomUUID().slice(0, 8)}` },
    );
    expect(compRes.pack.kind).toBe('payroll_budget_and_dept_cost_pack');
    const compJson = JSON.stringify(compRes);
    for (const secret of ['31234567', '4567890', '28765432', 'Solo Paid Name', 'Solo Zero Name', 'Solo Offer Candidate', 'Solo Paid Dept']) {
      expect(compJson).not.toContain(secret);
    }
    if (compRes.pack.kind === 'payroll_budget_and_dept_cost_pack') {
      // ALL 3 depts suppressed (complementary pulls in Team Dept because Solo Zero contributes 0 non-zero pay!)
      expect(compRes.pack.deptCost.departments.every((d) => d.suppressed)).toBe(true);
      expect(compRes.pack.budgetDepartments.every((d) => d.suppressed)).toBe(true);
      // ALL 2 TT133/TT99 cost functions suppressed (sales/641 has 1 emp -> pulls in admin/642!)
      expect(compRes.pack.deptCost.accountAllocations.every((a) => a.suppressed)).toBe(true);
      // Single trip expense contributor -> tripExpensesSuppressed = true and totalPersonnelCost nulled
      expect(compRes.pack.deptCost.tripExpensesSuppressed).toBe(true);
      expect(compRes.pack.deptCost.approvedTripExpenses).toBeNull();
      expect(compRes.pack.deptCost.totalPersonnelCost).toBeNull();
      // Single committed offer -> committedOffersSuppressed = true and offer totals nulled
      expect(compRes.pack.committedOffersSuppressed).toBe(true);
      expect(compRes.pack.budgetOrg.committedOffers).toBeNull();
      expect(compRes.pack.budgetOrg.actualPlusCommitted).toBeNull();
      expect(compRes.pack.budgetOrg.totalForecast).toBeNull();
    }

    // Case 3: Unassigned solo paid employee (omitted from departmentSplits) triggers complementary
    // suppression against a visible 2-person department so orgTotal - visible never leaks unassigned pay!
    const { orgId: unassOrg, entityId: unassEntity } = await createBudgetCaseOrg('Vy Budget Unassigned Org');
    const uDept = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES ($1, $2, $3, 'Assigned Dept', 'ASG', 'admin', $4)`,
      [unassOrg, uDept, unassEntity, owner],
    );
    const uSolo = randomUUID();
    const uTeam1 = randomUUID();
    const uTeam2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, department_id, display_name, status, created_by)
       VALUES
         ($1, $2, $3, NULL, 'Unassigned Solo Name', 'active', $4),
         ($1, $5, $3, $6, 'Assigned One', 'active', $4),
         ($1, $7, $3, $6, 'Assigned Two', 'active', $4)`,
      [unassOrg, uSolo, unassEntity, owner, uTeam1, uDept, uTeam2],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, pay_function, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', 41111222, 'admin', $5),
         ($1, $6, $3, $7, '2026-01-01'::date, 'indefinite', 'I', 20000000, 'admin', $5),
         ($1, $8, $3, $9, '2026-01-01'::date, 'indefinite', 'I', 20000000, 'admin', $5)`,
      [unassOrg, randomUUID(), unassEntity, uSolo, owner, randomUUID(), uTeam1, randomUUID(), uTeam2],
    );
    const unassRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_budget_and_dept_cost_pack', month },
      { actor: asUser(owner), orgId: unassOrg, idempotencyKey: `hr-vy-bc-unass-${randomUUID().slice(0, 8)}` },
    );
    expect(JSON.stringify(unassRes)).not.toContain('41111222');
    expect(JSON.stringify(unassRes)).not.toContain('Unassigned Solo Name');
    if (unassRes.pack.kind === 'payroll_budget_and_dept_cost_pack') {
      expect(unassRes.pack.budgetDepartments).toHaveLength(1);
      expect(unassRes.pack.budgetDepartments[0]!.suppressed).toBe(true);
    }

    // Case 4: 2-person department with 1 insured and 1 uninsured employee MUST be suppressed so
    // employerInsurance / unionFee never expose the insured employee's statutory wage.
    const { orgId: insOrg, entityId: insEntity } = await createBudgetCaseOrg('Vy Budget Mixed Insurance Org');
    const iDept = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES ($1, $2, $3, 'Mixed Ins Dept', 'MXI', 'admin', $4)`,
      [insOrg, iDept, insEntity, owner],
    );
    const iE1 = randomUUID();
    const iE2 = randomUUID();
    const iL1 = randomUUID();
    const iL2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, department_id, display_name, status, created_by)
       VALUES
         ($1, $2, $3, $4, 'Insured Solo', 'active', $5),
         ($1, $6, $3, $4, 'Uninsured Peer', 'active', $5)`,
      [insOrg, iE1, insEntity, iDept, owner, iE2],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, pay_function, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', 20000000, 'admin', $5),
         ($1, $6, $3, $7, '2026-01-01'::date, 'none', 'I', 20000000, 'admin', $5)`,
      [insOrg, iL1, insEntity, iE1, owner, iL2, iE2],
    );
    await seedLockedRunWithLines(insOrg, insEntity, month, [
      { employeeId: iE1, employmentId: iL1, gross: '20000000.00', employerInsurance: '4321000.00', unionFee: '432100.00', employerCost: '24753100.00' },
      { employeeId: iE2, employmentId: iL2, gross: '20000000.00', employerInsurance: '0.00', unionFee: '0.00', employerCost: '20000000.00' },
    ]);
    const insRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_budget_and_dept_cost_pack', month },
      { actor: asUser(owner), orgId: insOrg, idempotencyKey: `hr-vy-bc-ins-${randomUUID().slice(0, 8)}` },
    );
    const insJson = JSON.stringify(insRes);
    expect(insJson).not.toContain('4321000');
    expect(insJson).not.toContain('432100');
    if (insRes.pack.kind === 'payroll_budget_and_dept_cost_pack') {
      expect(insRes.pack.deptCost.totalsSuppressed).toBe(true);
      expect(insRes.pack.deptCost.employerInsurance).toBeNull();
      expect(insRes.pack.deptCost.employerUnionFee).toBeNull();
      expect(insRes.pack.deptCost.departments[0]!.suppressed).toBe(true);
    }

    // Case 5: Diverging budget vs cost complement ranks (shared suppression set) + cross-month offers.
    const { orgId: divOrg, entityId: divEntity } = await createBudgetCaseOrg('Vy Budget Diverging Complement Org');
    const d1 = randomUUID();
    const d2 = randomUUID();
    const d3 = randomUUID();
    const d4 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES
         ($1, $2, $3, 'Div Dept 1', 'D1', 'admin', $4),
         ($1, $5, $3, 'Div Dept 2', 'D2', 'admin', $4),
         ($1, $6, $3, 'Div Dept 3', 'D3', 'admin', $4),
         ($1, $7, $3, 'Div Dept 4', 'D4', 'admin', $4)`,
      [divOrg, d1, divEntity, owner, d2, d3, d4],
    );
    const op1 = randomUUID();
    const op2 = randomUUID();
    const op3 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.job_opening (org_id, id, legal_entity_id, department_id, title, region, status, created_by)
       VALUES
         ($1, $2, $3, $4, 'Open D1', 'I', 'open', $5),
         ($1, $6, $3, $7, 'Open D2', 'I', 'open', $5),
         ($1, $8, $3, $9, 'Open D3', 'I', 'open', $5)`,
      [divOrg, op1, divEntity, d1, owner, op2, d2, op3, d3],
    );
    const dEmps: Array<{ id: string; emplId: string; dept: string; gross: string }> = [
      { id: randomUUID(), emplId: randomUUID(), dept: d1, gross: '20000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: d1, gross: '20000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: d2, gross: '25000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: d2, gross: '25000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: d3, gross: '30000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: d3, gross: '30000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: d4, gross: '27654321.00' },
    ];
    for (const e of dEmps) {
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, department_id, display_name, status, created_by)
         VALUES ($1, $2, $3, $4, 'Div Synthetic', 'active', $5)`,
        [divOrg, e.id, divEntity, e.dept, owner],
      );
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employment
           (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, pay_function, created_by)
         VALUES ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', $5::numeric(20,2), 'admin', $6)`,
        [divOrg, e.emplId, divEntity, e.id, e.gross, owner],
      );
    }
    await seedLockedRunWithLines(
      divOrg,
      divEntity,
      month,
      dEmps.map((e) => ({
        employeeId: e.id,
        employmentId: e.emplId,
        gross: e.gross,
        employerInsurance: '0.00',
        unionFee: '0.00',
        employerCost: e.gross,
      })),
    );
    // D1 has 1 offer starting in month0 (secret 19876543), D2 has 1 offer starting in month+2 (11111111),
    // D3 has 2 offers starting in month0 (20000000 each).
    const c1 = randomUUID();
    const c2 = randomUUID();
    const c3a = randomUUID();
    const c3b = randomUUID();
    for (const cid of [c1, c2, c3a, c3b]) {
      await adminPool.query(
        `INSERT INTO ludy_hr.candidate (org_id, id, legal_entity_id, source, display_name, stage, created_by)
         VALUES ($1, $2, $3, 'direct', 'Div Candidate', 'offer', $4)`,
        [divOrg, cid, divEntity, owner],
      );
    }
    await adminPool.query(
      `INSERT INTO ludy_hr.job_offer (org_id, id, legal_entity_id, candidate_id, opening_id, job_title, offered_base_wage, start_on, status, created_by)
       VALUES
         ($1, $2, $3, $4, $5, 'Eng D1', 19876543.00, '2026-10-20'::date, 'accepted', $6),
         ($1, $7, $3, $8, $9, 'Eng D2', 11111111.00, '2026-12-20'::date, 'accepted', $6),
         ($1, $10, $3, $11, $12, 'Eng D3a', 20000000.00, '2026-10-20'::date, 'accepted', $6),
         ($1, $13, $3, $14, $12, 'Eng D3b', 20000000.00, '2026-10-20'::date, 'accepted', $6)`,
      [divOrg, randomUUID(), divEntity, c1, op1, owner, randomUUID(), c2, op2, randomUUID(), c3a, op3, randomUUID(), c3b],
    );
    const divRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_budget_and_dept_cost_pack', month },
      { actor: asUser(owner), orgId: divOrg, idempotencyKey: `hr-vy-bc-div-${randomUUID().slice(0, 8)}` },
    );
    const divJson = JSON.stringify(divRes);
    expect(divJson).not.toContain('27654321');
    expect(divJson).not.toContain('19876543');
    if (divRes.pack.kind === 'payroll_budget_and_dept_cost_pack') {
      // Every department suppressed in budgetDepartments must match suppressed count in deptCost.departments.
      expect(divRes.pack.suppressedBudgetDepartmentCount).toBe(divRes.pack.deptCost.suppressedDepartmentCount);
      // Verify no visible department in either view leaves D4 (headcount 1) isolable by subtraction.
      const visibleBudgetSum = divRes.pack.budgetDepartments.filter((d) => !d.suppressed);
      const visibleCostSum = divRes.pack.deptCost.departments.filter((d) => !d.suppressed);
      expect(visibleBudgetSum.length).toBe(visibleCostSum.length);
    }

    // Case 6: Visible departments alongside suppressed sales function (bidirectional joint-cell guard).
    // Dept X = {a: sales; b,c,d: admin}, Dept Y = {e,f: production}. Both depts have >= 2 people,
    // so only sales is directly suppressed; costFnItems MUST all be suppressed so X - admin never leaks a!
    const { orgId: jfOrg, entityId: jfEntity } = await createBudgetCaseOrg('Vy Budget Joint Cell Org');
    const jx = randomUUID();
    const jy = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES
         ($1, $2, $3, 'Joint X', 'JX', 'admin', $4),
         ($1, $5, $3, 'Joint Y', 'JY', 'production', $4)`,
      [jfOrg, jx, jfEntity, owner, jy],
    );
    const jRows = [
      { id: randomUUID(), emplId: randomUUID(), dept: jx, fn: 'sales', gross: '33445566.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: jx, fn: 'admin', gross: '20000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: jx, fn: 'admin', gross: '20000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: jx, fn: 'admin', gross: '20000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: jy, fn: 'production', gross: '22000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: jy, fn: 'production', gross: '22000000.00' },
    ];
    for (const r of jRows) {
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, department_id, display_name, status, created_by)
         VALUES ($1, $2, $3, $4, 'Joint Synthetic', 'active', $5)`,
        [jfOrg, r.id, jfEntity, r.dept, owner],
      );
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employment
           (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, pay_function, created_by)
         VALUES ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', $5::numeric(20,2), $6, $7)`,
        [jfOrg, r.emplId, jfEntity, r.id, r.gross, r.fn, owner],
      );
    }
    await seedLockedRunWithLines(
      jfOrg,
      jfEntity,
      month,
      jRows.map((r) => ({
        employeeId: r.id,
        employmentId: r.emplId,
        gross: r.gross,
        employerInsurance: '0.00',
        unionFee: '0.00',
        employerCost: r.gross,
      })),
    );
    const jfRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_budget_and_dept_cost_pack', month },
      { actor: asUser(owner), orgId: jfOrg, idempotencyKey: `hr-vy-bc-jf-${randomUUID().slice(0, 8)}` },
    );
    expect(JSON.stringify(jfRes)).not.toContain('33445566');
    if (jfRes.pack.kind === 'payroll_budget_and_dept_cost_pack') {
      expect(jfRes.pack.deptCost.accountAllocations.every((a) => a.suppressed)).toBe(true);
    }

    // Case 7: Piece-rate employee with base_wage=0 and no locked piece pay + 1 monthly employee
    // (no payroll run): run-rate MUST suppress the dept and org budgetCap so the monthly wage never leaks!
    const { orgId: prOrg, entityId: prEntity } = await createBudgetCaseOrg('Vy Budget Piece Rate Org');
    const prDept = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES ($1, $2, $3, 'Piece Dept', 'PRD', 'production', $4)`,
      [prOrg, prDept, prEntity, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_budget_plan
         (org_id, id, legal_entity_id, fiscal_year, period_month, scope_type, payroll_cap_vnd, employer_burden_included, status, created_by)
       VALUES ($1, $2, $3, 2026, $4, 'org', 30000000.00, true, 'active', $5)`,
      [prOrg, randomUUID(), prEntity, month, owner],
    );
    const prMonthly = randomUUID();
    const prPiece = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, department_id, display_name, status, created_by)
       VALUES
         ($1, $2, $3, $4, 'Monthly Solo', 'active', $5),
         ($1, $6, $3, $4, 'New Piece Worker', 'active', $5)`,
      [prOrg, prMonthly, prEntity, prDept, owner, prPiece],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, pay_basis, base_wage, piece_rate, pay_function, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', 'monthly', 22334455, NULL, 'production', $5),
         ($1, $6, $3, $7, '2026-10-01'::date, 'indefinite', 'I', 'piece_rate', 0, 50000, 'production', $5)`,
      [prOrg, randomUUID(), prEntity, prMonthly, owner, randomUUID(), prPiece],
    );
    const prRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_budget_and_dept_cost_pack', month },
      { actor: asUser(owner), orgId: prOrg, idempotencyKey: `hr-vy-bc-pr-${randomUUID().slice(0, 8)}` },
    );
    expect(JSON.stringify(prRes)).not.toContain('22334455');
    if (prRes.pack.kind === 'payroll_budget_and_dept_cost_pack') {
      expect(prRes.pack.budgetTotalsSuppressed).toBe(true);
      expect(prRes.pack.budgetOrg.budgetCap).toBeNull();
      expect(prRes.pack.budgetOrg.status).toBe('no_budget');
      expect(prRes.pack.overBudgetScopeCount).toBe(0);
      expect(prRes.pack.nearCapScopeCount).toBe(0);
      expect(prRes.pack.budgetDepartments[0]!.suppressed).toBe(true);
      expect(prRes.pack.budgetDepartments[0]!.budgetCap).toBeNull();
      expect(prRes.pack.budgetDepartments[0]!.status).toBe('no_budget');
    }

    // Case 8: Per-amount dept x payFunction solo-cell guard (insurance leak when every partition has >= 2 contributors).
    // Dept X = {a: sales insured, b: sales uninsured, c,d: admin insured}; Dept Y = {e,f: sales insured}.
    const { orgId: insCellOrg, entityId: insCellEntity } = await createBudgetCaseOrg('Vy Budget DeptFn Ins Cell Org');
    const icX = randomUUID();
    const icY = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES
         ($1, $2, $3, 'IC X', 'ICX', 'admin', $4),
         ($1, $5, $3, 'IC Y', 'ICY', 'sales', $4)`,
      [insCellOrg, icX, insCellEntity, owner, icY],
    );
    const icRows = [
      { id: randomUUID(), emplId: randomUUID(), dept: icX, fn: 'sales', gross: '20000000.00', ins: '4455667.00', union: '445566.00', cost: '24901233.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: icX, fn: 'sales', gross: '20000000.00', ins: '0.00', union: '0.00', cost: '20000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: icX, fn: 'admin', gross: '20000000.00', ins: '4000000.00', union: '400000.00', cost: '24400000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: icX, fn: 'admin', gross: '20000000.00', ins: '4000000.00', union: '400000.00', cost: '24400000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: icY, fn: 'sales', gross: '20000000.00', ins: '4000000.00', union: '400000.00', cost: '24400000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: icY, fn: 'sales', gross: '20000000.00', ins: '4000000.00', union: '400000.00', cost: '24400000.00' },
    ];
    for (const r of icRows) {
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, department_id, display_name, status, created_by)
         VALUES ($1, $2, $3, $4, 'IC Synthetic', 'active', $5)`,
        [insCellOrg, r.id, insCellEntity, r.dept, owner],
      );
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employment
           (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, pay_function, created_by)
         VALUES ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', $5::numeric(20,2), $6, $7)`,
        [insCellOrg, r.emplId, insCellEntity, r.id, r.gross, r.fn, owner],
      );
    }
    await seedLockedRunWithLines(
      insCellOrg,
      insCellEntity,
      month,
      icRows.map((r) => ({
        employeeId: r.id,
        employmentId: r.emplId,
        gross: r.gross,
        employerInsurance: r.ins,
        unionFee: r.union,
        employerCost: r.cost,
      })),
    );
    const icRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_budget_and_dept_cost_pack', month },
      { actor: asUser(owner), orgId: insCellOrg, idempotencyKey: `hr-vy-bc-ic-${randomUUID().slice(0, 8)}` },
    );
    expect(JSON.stringify(icRes)).not.toContain('4455667');
    if (icRes.pack.kind === 'payroll_budget_and_dept_cost_pack') {
      expect(icRes.pack.deptCost.accountAllocations.every((a) => a.suppressed)).toBe(true);
    }

    // Case 9: Separate waged vs actual dept x branch cell guard (locked run, zero-pay colleague in shared cell).
    // Dept X={a,b,c,d}, Dept Y={e,f}; Branch P={a,b,e,f}, Branch Q={c,d}; b has zero pay in the locked run.
    const { orgId: brOrg, entityId: brEntity } = await createBudgetCaseOrg('Vy Budget DeptBranch Cell Org');
    const bx = randomUUID();
    const by = randomUUID();
    const bp = randomUUID();
    const bq = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES
         ($1, $2, $3, 'Br X', 'BX', 'admin', $4),
         ($1, $5, $3, 'Br Y', 'BY', 'admin', $4)`,
      [brOrg, bx, brEntity, owner, by],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.work_location (org_id, id, legal_entity_id, name, code, created_by)
       VALUES
         ($1, $2, $3, 'Loc P', 'LP', $4),
         ($1, $5, $3, 'Loc Q', 'LQ', $4)`,
      [brOrg, bp, brEntity, owner, bq],
    );
    const brRows = [
      { id: randomUUID(), emplId: randomUUID(), dept: bx, loc: bp, wage: '29876543.00', runGross: '29876543.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: bx, loc: bp, wage: '20000000.00', runGross: '0.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: bx, loc: bq, wage: '20000000.00', runGross: '20000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: bx, loc: bq, wage: '20000000.00', runGross: '20000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: by, loc: bp, wage: '20000000.00', runGross: '20000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: by, loc: bp, wage: '20000000.00', runGross: '20000000.00' },
    ];
    for (const r of brRows) {
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, department_id, home_location_id, display_name, status, created_by)
         VALUES ($1, $2, $3, $4, $5, 'Br Synthetic', 'active', $6)`,
        [brOrg, r.id, brEntity, r.dept, r.loc, owner],
      );
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employment
           (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, pay_function, created_by)
         VALUES ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', $5::numeric(20,2), 'admin', $6)`,
        [brOrg, r.emplId, brEntity, r.id, r.wage, owner],
      );
    }
    await seedLockedRunWithLines(
      brOrg,
      brEntity,
      month,
      brRows.map((r) => ({
        employeeId: r.id,
        employmentId: r.emplId,
        gross: r.runGross,
        employerInsurance: '0.00',
        unionFee: '0.00',
        employerCost: r.runGross,
      })),
    );
    const brRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_budget_and_dept_cost_pack', month },
      { actor: asUser(owner), orgId: brOrg, idempotencyKey: `hr-vy-bc-br-${randomUUID().slice(0, 8)}` },
    );
    expect(JSON.stringify(brRes)).not.toContain('29876543');
    if (brRes.pack.kind === 'payroll_budget_and_dept_cost_pack') {
      expect(brRes.pack.budgetBranches.every((b) => b.suppressed)).toBe(true);
    }

    // Case 10: hideOffers (committedOffersSuppressed = true with budgetTotalsSuppressed = false)
    // neutralizes cashCliffCount60d and cashCliffReasons to close the 10% cap binary-search oracle (#14276).
    const { orgId: cliffOrg, entityId: cliffEntity } = await createBudgetCaseOrg('Vy Budget Cliff Oracle Org');
    const clDept = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES ($1, $2, $3, 'Cliff Dept', 'CLF', 'admin', $4)`,
      [cliffOrg, clDept, cliffEntity, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_budget_plan
         (org_id, id, legal_entity_id, fiscal_year, period_month, scope_type, payroll_cap_vnd, employer_burden_included, status, created_by)
       VALUES ($1, $2, $3, 2026, $4, 'org', 100000000.00, true, 'active', $5)`,
      [cliffOrg, randomUUID(), cliffEntity, month, owner],
    );
    const clEmp1 = randomUUID();
    const clEmp2 = randomUUID();
    const clEmpl1 = randomUUID();
    const clEmpl2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, department_id, display_name, status, created_by)
       VALUES
         ($1, $2, $3, $4, 'Cliff One', 'active', $5),
         ($1, $6, $3, $4, 'Cliff Two', 'active', $5)`,
      [cliffOrg, clEmp1, cliffEntity, clDept, owner, clEmp2],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, pay_function, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', 20000000, 'admin', $5),
         ($1, $6, $3, $7, '2026-01-01'::date, 'indefinite', 'I', 20000000, 'admin', $5)`,
      [cliffOrg, clEmpl1, cliffEntity, clEmp1, owner, clEmpl2, clEmp2],
    );
    await seedLockedRunWithLines(cliffOrg, cliffEntity, month, [
      { employeeId: clEmp1, employmentId: clEmpl1, gross: '20000000.00', employerInsurance: '0.00', unionFee: '0.00', employerCost: '20000000.00' },
      { employeeId: clEmp2, employmentId: clEmpl2, gross: '20000000.00', employerInsurance: '0.00', unionFee: '0.00', employerCost: '20000000.00' },
    ]);
    // 1 committed offer starting in month 0 (2026-10-05) plus 1 planned hire line (>10% spike in month 0).
    const clCand = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.candidate (org_id, id, legal_entity_id, source, display_name, stage, created_by)
       VALUES ($1, $2, $3, 'direct', 'Cliff Candidate', 'offer', $4)`,
      [cliffOrg, clCand, cliffEntity, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.job_offer (org_id, id, legal_entity_id, candidate_id, job_title, offered_base_wage, start_on, status, created_by)
       VALUES ($1, $2, $3, $4, 'Cliff Role', 30000000.00, '2026-10-05'::date, 'accepted', $5)`,
      [cliffOrg, randomUUID(), cliffEntity, clCand, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.headcount_budget_line
         (org_id, id, legal_entity_id, fiscal_year, scope_type, role_title, approved_headcount, planned_monthly_gross_vnd, planned_start_month, status, created_by)
       VALUES ($1, $2, $3, 2026, 'org', 'Planned Cliff Engineer', 4, 50000000.00, $4, 'active', $5)`,
      [cliffOrg, randomUUID(), cliffEntity, month, owner],
    );
    const clRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_budget_and_dept_cost_pack', month, language: 'vi' },
      { actor: asUser(owner), orgId: cliffOrg, idempotencyKey: `hr-vy-bc-cliff-${randomUUID().slice(0, 8)}` },
    );
    if (clRes.pack.kind === 'payroll_budget_and_dept_cost_pack') {
      expect(clRes.pack.budgetTotalsSuppressed).toBe(false);
      expect(clRes.pack.committedOffersSuppressed).toBe(true);
      expect(clRes.pack.cashCliffsSuppressed).toBe(true);
      expect(clRes.pack.budgetOrg.status).toBe('no_budget');
      expect(clRes.pack.cashCliffCount60d).toBe(0);
      expect(clRes.pack.cashCliffReasons).toEqual([]);
      expect(clRes.summaryVi).toContain('mốc đột biến dòng tiền 60 ngày: ẩn (PDPL)');
      expect(clRes.summaryEn).toContain('60d cash cliffs: suppressed (PDPL)');
      expect(clRes.summaryVi).not.toContain('0 mốc đột biến');
    }

    // Case 10b: Solo committed offer starting in month +1 (2026-11-05) leaves month-0 hideOffers false,
    // yet horizon-wide cliff suppression MUST still neutralize cashCliffCount60d and cashCliffReasons,
    // set cashCliffsSuppressed = true (no false all-clear), and stage a neutral review task (#14276).
    const { orgId: cl2Org, entityId: cl2Entity } = await createBudgetCaseOrg('Vy Budget Future Cliff Oracle Org');
    const cl2Dept = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES ($1, $2, $3, 'Future Cliff Dept', 'FCL', 'admin', $4)`,
      [cl2Org, cl2Dept, cl2Entity, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_budget_plan
         (org_id, id, legal_entity_id, fiscal_year, period_month, scope_type, payroll_cap_vnd, employer_burden_included, status, created_by)
       VALUES ($1, $2, $3, 2026, $4, 'org', 100000000.00, true, 'active', $5)`,
      [cl2Org, randomUUID(), cl2Entity, month, owner],
    );
    const cl2Emp1 = randomUUID();
    const cl2Emp2 = randomUUID();
    const cl2Empl1 = randomUUID();
    const cl2Empl2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, department_id, display_name, status, created_by)
       VALUES
         ($1, $2, $3, $4, 'Future Cliff One', 'active', $5),
         ($1, $6, $3, $4, 'Future Cliff Two', 'active', $5)`,
      [cl2Org, cl2Emp1, cl2Entity, cl2Dept, owner, cl2Emp2],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, pay_function, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', 20000000, 'admin', $5),
         ($1, $6, $3, $7, '2026-01-01'::date, 'indefinite', 'I', 20000000, 'admin', $5)`,
      [cl2Org, cl2Empl1, cl2Entity, cl2Emp1, owner, cl2Empl2, cl2Emp2],
    );
    await seedLockedRunWithLines(cl2Org, cl2Entity, month, [
      { employeeId: cl2Emp1, employmentId: cl2Empl1, gross: '20000000.00', employerInsurance: '0.00', unionFee: '0.00', employerCost: '20000000.00' },
      { employeeId: cl2Emp2, employmentId: cl2Empl2, gross: '20000000.00', employerInsurance: '0.00', unionFee: '0.00', employerCost: '20000000.00' },
    ]);
    const cl2Cand = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.candidate (org_id, id, legal_entity_id, source, display_name, stage, created_by)
       VALUES ($1, $2, $3, 'direct', 'Future Cliff Candidate', 'offer', $4)`,
      [cl2Org, cl2Cand, cl2Entity, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.job_offer (org_id, id, legal_entity_id, candidate_id, job_title, offered_base_wage, start_on, status, created_by)
       VALUES ($1, $2, $3, $4, 'Future Cliff Role', 30000000.00, '2026-11-05'::date, 'accepted', $5)`,
      [cl2Org, randomUUID(), cl2Entity, cl2Cand, owner],
    );
    const cl2Res = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_budget_and_dept_cost_pack', month, stageTasks: true, language: 'vi' },
      { actor: asUser(owner), orgId: cl2Org, idempotencyKey: `hr-vy-bc-cliff2-${randomUUID().slice(0, 8)}` },
    );
    if (cl2Res.pack.kind === 'payroll_budget_and_dept_cost_pack') {
      expect(cl2Res.pack.budgetTotalsSuppressed).toBe(false);
      expect(cl2Res.pack.committedOffersSuppressed).toBe(false);
      expect(cl2Res.pack.cashCliffsSuppressed).toBe(true);
      expect(cl2Res.pack.cashCliffCount60d).toBe(0);
      expect(cl2Res.pack.cashCliffReasons).toEqual([]);
      expect(cl2Res.summaryVi).toContain('mốc đột biến dòng tiền 60 ngày: ẩn (PDPL)');
      expect(cl2Res.summaryEn).toContain('60d cash cliffs: suppressed (PDPL)');
      expect(cl2Res.summaryVi).not.toContain('0 mốc đột biến');
    }
    expect(cl2Res.stagedTaskIds).toHaveLength(1);

    // Case 10c: Solo recurring allowance starting in month +1 (2026-11-01) with zero offers and no
    // headcount change MUST still suppress 60-day cash cliffs via person-keyed scheduledRaises (#14276).
    const { orgId: cl3Org, entityId: cl3Entity } = await createBudgetCaseOrg('Vy Budget Allowance Cliff Org');
    const cl3Dept = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES ($1, $2, $3, 'Allowance Cliff Dept', 'ACL', 'admin', $4)`,
      [cl3Org, cl3Dept, cl3Entity, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_budget_plan
         (org_id, id, legal_entity_id, fiscal_year, period_month, scope_type, payroll_cap_vnd, employer_burden_included, status, created_by)
       VALUES ($1, $2, $3, 2026, $4, 'org', 100000000.00, true, 'active', $5)`,
      [cl3Org, randomUUID(), cl3Entity, month, owner],
    );
    const cl3Emp1 = randomUUID();
    const cl3Emp2 = randomUUID();
    const cl3Empl1 = randomUUID();
    const cl3Empl2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, department_id, display_name, status, created_by)
       VALUES
         ($1, $2, $3, $4, 'Allowance One', 'active', $5),
         ($1, $6, $3, $4, 'Allowance Two', 'active', $5)`,
      [cl3Org, cl3Emp1, cl3Entity, cl3Dept, owner, cl3Emp2],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, pay_function, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', 20000000, 'admin', $5),
         ($1, $6, $3, $7, '2026-01-01'::date, 'indefinite', 'I', 20000000, 'admin', $5)`,
      [cl3Org, cl3Empl1, cl3Entity, cl3Emp1, owner, cl3Empl2, cl3Emp2],
    );
    await seedLockedRunWithLines(cl3Org, cl3Entity, month, [
      { employeeId: cl3Emp1, employmentId: cl3Empl1, gross: '20000000.00', employerInsurance: '0.00', unionFee: '0.00', employerCost: '20000000.00' },
      { employeeId: cl3Emp2, employmentId: cl3Empl2, gross: '20000000.00', employerInsurance: '0.00', unionFee: '0.00', employerCost: '20000000.00' },
    ]);
    await adminPool.query(
      `INSERT INTO ludy_hr.recurring_allowance
         (org_id, id, legal_entity_id, employee_id, code, label, amount, tax_exempt_amount, named_in_contract, active, effective_from, created_by)
       VALUES ($1, $2, $3, $4, 'responsibility', 'Future Resp Allow', 12000000.00, 0.00, true, true, '2026-11-01'::date, $5)`,
      [cl3Org, randomUUID(), cl3Entity, cl3Emp1, owner],
    );
    const cl3Res = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_budget_and_dept_cost_pack', month, language: 'vi' },
      { actor: asUser(owner), orgId: cl3Org, idempotencyKey: `hr-vy-bc-cliff3-${randomUUID().slice(0, 8)}` },
    );
    if (cl3Res.pack.kind === 'payroll_budget_and_dept_cost_pack') {
      expect(cl3Res.pack.budgetTotalsSuppressed).toBe(false);
      expect(cl3Res.pack.committedOffersSuppressed).toBe(false);
      expect(cl3Res.pack.cashCliffsSuppressed).toBe(true);
      expect(cl3Res.pack.cashCliffCount60d).toBe(0);
      expect(cl3Res.pack.cashCliffReasons).toEqual([]);
      expect(cl3Res.summaryVi).toContain('mốc đột biến dòng tiền 60 ngày: ẩn (PDPL)');
    }

    // Case 11: Solo cost-only employee (gross = 0, employer_cost != 0) with employer_burden_included = false
    // across ALL scopes must still be registered in locsByEmp so hasSoloBudgetBranchCostFnCell suppresses
    // budgetBranches (#14276).
    const { orgId: coOrg, entityId: coEntity } = await createBudgetCaseOrg('Vy Budget CostOnly BranchFn Org');
    const coX = randomUUID();
    const coY = randomUUID();
    const coP = randomUUID();
    const coQ = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES
         ($1, $2, $3, 'CO X', 'COX', 'admin', $4),
         ($1, $5, $3, 'CO Y', 'COY', 'admin', $4)`,
      [coOrg, coX, coEntity, owner, coY],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.work_location (org_id, id, legal_entity_id, name, code, created_by)
       VALUES
         ($1, $2, $3, 'CO P', 'COP', $4),
         ($1, $5, $3, 'CO Q', 'COQ', $4)`,
      [coOrg, coP, coEntity, owner, coQ],
    );
    // Matching employer_burden_included = false across org, dept, and branch prevents burden-mismatch
    // from masking the exact hasSoloBudgetBranchCostFnCell regression.
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_budget_plan
         (org_id, id, legal_entity_id, fiscal_year, period_month, scope_type, department_id, work_location_id, payroll_cap_vnd, employer_burden_included, status, created_by)
       VALUES
         ($1, $2, $3, 2026, $4, 'org', NULL, NULL, 500000000.00, false, 'active', $5),
         ($1, $6, $3, 2026, $4, 'department', $7, NULL, 300000000.00, false, 'active', $5),
         ($1, $8, $3, 2026, $4, 'department', $9, NULL, 300000000.00, false, 'active', $5),
         ($1, $10, $3, 2026, $4, 'work_location', NULL, $11, 300000000.00, false, 'active', $5),
         ($1, $12, $3, 2026, $4, 'work_location', NULL, $13, 300000000.00, false, 'active', $5)`,
      [coOrg, randomUUID(), coEntity, month, owner, randomUUID(), coX, randomUUID(), coY, randomUUID(), coP, randomUUID(), coQ],
    );
    const coRows = [
      { id: randomUUID(), emplId: randomUUID(), dept: coX, loc: coP, fn: 'sales', wage: '0.00', gross: '0.00', cost: '35555666.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: coX, loc: coQ, fn: 'sales', wage: '0.00', gross: '0.00', cost: '36666777.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: coX, loc: coP, fn: 'admin', wage: '20000000.00', gross: '20000000.00', cost: '20000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: coX, loc: coP, fn: 'admin', wage: '20000000.00', gross: '20000000.00', cost: '20000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: coX, loc: coQ, fn: 'admin', wage: '20000000.00', gross: '20000000.00', cost: '20000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: coX, loc: coQ, fn: 'admin', wage: '20000000.00', gross: '20000000.00', cost: '20000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: coY, loc: coP, fn: 'admin', wage: '20000000.00', gross: '20000000.00', cost: '20000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: coY, loc: coP, fn: 'admin', wage: '20000000.00', gross: '20000000.00', cost: '20000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: coY, loc: coQ, fn: 'sales', wage: '20000000.00', gross: '20000000.00', cost: '20000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: coY, loc: coQ, fn: 'sales', wage: '20000000.00', gross: '20000000.00', cost: '20000000.00' },
    ];
    for (const r of coRows) {
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, department_id, home_location_id, display_name, status, created_by)
         VALUES ($1, $2, $3, $4, $5, 'CO Synthetic', 'active', $6)`,
        [coOrg, r.id, coEntity, r.dept, r.loc, owner],
      );
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employment
           (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, pay_function, created_by)
         VALUES ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', $5::numeric(20,2), $6, $7)`,
        [coOrg, r.emplId, coEntity, r.id, r.wage, r.fn, owner],
      );
    }
    await seedLockedRunWithLines(
      coOrg,
      coEntity,
      month,
      coRows.map((r) => ({
        employeeId: r.id,
        employmentId: r.emplId,
        gross: r.gross,
        employerInsurance: '0.00',
        unionFee: '0.00',
        employerCost: r.cost,
      })),
    );
    const coRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_budget_and_dept_cost_pack', month },
      { actor: asUser(owner), orgId: coOrg, idempotencyKey: `hr-vy-bc-co-${randomUUID().slice(0, 8)}` },
    );
    const coJson = JSON.stringify(coRes);
    expect(coJson).not.toContain('35555666');
    expect(coJson).not.toContain('36666777');
    if (coRes.pack.kind === 'payroll_budget_and_dept_cost_pack') {
      expect(coRes.pack.budgetDepartments.every((d) => !d.suppressed)).toBe(true);
      expect(coRes.pack.deptCost.accountAllocations.every((a) => !a.suppressed)).toBe(true);
      expect(coRes.pack.budgetBranches.every((b) => b.suppressed)).toBe(true);
    }

    // Case 12: employer_burden_included mismatch (org = false, dept plan omitted -> defaults to true)
    // suppresses budgetDepartments and budgetBranches so (org - scope) cannot isolate employer burden (#14276).
    const { orgId: bmOrg, entityId: bmEntity } = await createBudgetCaseOrg('Vy Budget Burden Mismatch Org');
    const bmD1 = randomUUID();
    const bmD2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES
         ($1, $2, $3, 'BM D1', 'BMD1', 'admin', $4),
         ($1, $5, $3, 'BM D2', 'BMD2', 'admin', $4)`,
      [bmOrg, bmD1, bmEntity, owner, bmD2],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_budget_plan
         (org_id, id, legal_entity_id, fiscal_year, period_month, scope_type, payroll_cap_vnd, employer_burden_included, status, created_by)
       VALUES ($1, $2, $3, 2026, $4, 'org', 200000000.00, false, 'active', $5)`,
      [bmOrg, randomUUID(), bmEntity, month, owner],
    );
    const bmRows = [
      { id: randomUUID(), emplId: randomUUID(), dept: bmD1 },
      { id: randomUUID(), emplId: randomUUID(), dept: bmD1 },
      { id: randomUUID(), emplId: randomUUID(), dept: bmD2 },
      { id: randomUUID(), emplId: randomUUID(), dept: bmD2 },
    ];
    for (const r of bmRows) {
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, department_id, display_name, status, created_by)
         VALUES ($1, $2, $3, $4, 'BM Synthetic', 'active', $5)`,
        [bmOrg, r.id, bmEntity, r.dept, owner],
      );
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employment
           (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, pay_function, created_by)
         VALUES ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', 20000000.00, 'admin', $5)`,
        [bmOrg, r.emplId, bmEntity, r.id, owner],
      );
    }
    await seedLockedRunWithLines(
      bmOrg,
      bmEntity,
      month,
      bmRows.map((r) => ({
        employeeId: r.id,
        employmentId: r.emplId,
        gross: '20000000.00',
        employerInsurance: '4000000.00',
        unionFee: '400000.00',
        employerCost: '24400000.00',
      })),
    );
    const bmRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_budget_and_dept_cost_pack', month },
      { actor: asUser(owner), orgId: bmOrg, idempotencyKey: `hr-vy-bc-bm-${randomUUID().slice(0, 8)}` },
    );
    if (bmRes.pack.kind === 'payroll_budget_and_dept_cost_pack') {
      expect(bmRes.pack.budgetDepartments).toHaveLength(2);
      expect(bmRes.pack.budgetDepartments.every((d) => d.suppressed)).toBe(true);
    }
  });

  it('runs contractors_and_recruiting_pipeline_pack (#10) with strict k-anonymity, complementary suppression, zero PII, RBAC, and global mode (#14300)', async () => {
    const db = createDb(appPool);
    const owner = await upsertIdentity(db, {
      issuer: 'hr-vy-ctv-rec',
      subject: `owner-${randomUUID()}`,
      email: `owner-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });
    const admin = await upsertIdentity(db, {
      issuer: 'hr-vy-ctv-rec',
      subject: `admin-${randomUUID()}`,
      email: `admin-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });
    const member = await upsertIdentity(db, {
      issuer: 'hr-vy-ctv-rec',
      subject: `member-${randomUUID()}`,
      email: `member-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });
    const otherOwner = await upsertIdentity(db, {
      issuer: 'hr-vy-ctv-rec',
      subject: `other-${randomUUID()}`,
      email: `other-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });

    const { orgId } = await createOrg(rt, asUser(owner), 'Vy Pack10 Org');
    const { orgId: otherOrgId } = await createOrg(rt, asUser(otherOwner), 'Vy Pack10 Other Org');
    const entityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY created_at ASC LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;
    const otherEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY created_at ASC LIMIT 1`,
        [otherOrgId],
      )
    ).rows[0]!.id;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member')`,
      [orgId, admin, member],
    );

    const month = '2026-10';
    const taxYear = 2026;
    const contractorName1 = 'CTV Alpha Sample';
    const contractorName2 = 'CTV Beta Sample';
    const contractorName3 = 'CTV Gamma Sample';
    const candidateName1 = 'Candidate Alpha Sample';
    const candidateNote1 = 'Interview note sample XYZ';

    const c1 = randomUUID();
    const c2 = randomUUID();
    const c3 = randomUUID();
    const cErased = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor
         (org_id, id, legal_entity_id, display_name, residency_status, has_tax_code, tax_code_sealed, status, ended_on, erased_at, created_by)
       VALUES
         ($1, $2, $6, $7, 'resident', true, 'ludy:s1:fake-tax-1', 'active', NULL, NULL, $10),
         ($1, $3, $6, $8, 'resident', true, 'ludy:s1:fake-tax-2', 'active', NULL, NULL, $10),
         ($1, $4, $6, $9, 'resident', false, NULL, 'active', NULL, NULL, $10),
         ($1, $5, $6, 'Erased CTV', 'resident', false, NULL, 'ended', '2010-01-01'::date, pg_catalog.now(), $10)`,
      [orgId, c1, c2, c3, cErased, entityId, contractorName1, contractorName2, contractorName3, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor_commitment
         (org_id, id, contractor_id, tax_year, commitment_code, signed_on, estimated_annual_income_below_threshold, status, created_by)
       VALUES
         ($1, $2, $3, $4, '08/CK-TNCN', '2026-01-10'::date, true, 'active', $5)`,
      [orgId, randomUUID(), c1, taxYear, owner],
    );

    // Case 1: 1 solo draft payout (c1: 10M, pit 0) + 2 approved unpaid payouts (c2: 20M/2M, c3: 30M/3M)
    // -> pending directly suppressed, totalUnpaid complementarily suppressed, approvedUnpaid visible!
    const pDraft1 = randomUUID();
    const pApp1 = randomUUID();
    const pApp2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor_payout
         (org_id, id, legal_entity_id, contractor_id, payout_month, payout_date, description, cost_function,
          gross_amount, pit_rate, pit_amount, net_amount, status, approved_by, approved_at, payment_method, currency, localization_pack, created_by)
       VALUES
         ($1, $2, $5, $6, $9, '2026-10-05'::date, 'Alpha Draft', 'admin', 10000000, 0, 0, 10000000, 'draft', NULL, NULL, 'bank', 'VND', 'vn', $10),
         ($1, $3, $5, $7, $9, '2026-10-06'::date, 'Beta Approved', 'admin', 20000000, 0.1, 2000000, 18000000, 'approved', $10, pg_catalog.now(), 'bank', 'VND', 'vn', $10),
         ($1, $4, $5, $8, $9, '2026-10-07'::date, 'Gamma Approved', 'admin', 30000000, 0.1, 3000000, 27000000, 'approved', $10, pg_catalog.now(), 'bank', 'VND', 'vn', $10)`,
      [orgId, pDraft1, pApp1, pApp2, entityId, c1, c2, c3, month, owner],
    );

    // Seed recruiting pipeline: 1 open role, 1 SLA-overdue screening, 1 overdue scorecard, 1 expiring offer, 1 solo hire (tth suppressed), 1 erased candidate
    const openingId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.job_opening (org_id, id, legal_entity_id, title, status, created_by)
       VALUES ($1, $2, $3, 'Secret Senior Dev Role', 'open', $4)`,
      [orgId, openingId, entityId, owner],
    );
    const candStalled = randomUUID();
    const candScorecard = randomUUID();
    const candOffer = randomUUID();
    const candHired = randomUUID();
    const candErased = randomUUID();
    const now = new Date();
    const tenDaysAgo = new Date(now.getTime() - 10 * 86_400_000);
    const fortyEightHoursAgo = new Date(now.getTime() - 48 * 3_600_000);
    const fiftyHoursAgo = new Date(now.getTime() - 50 * 3_600_000);
    const offerExpiryIso = addDaysIso(new Date(now.getTime() + 7 * 3_600_000).toISOString().slice(0, 10), 2);
    const empId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES ($1, $2, $3, 'Hired Emp', 'active', $4)`,
      [orgId, empId, entityId, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.candidate
         (org_id, id, legal_entity_id, opening_id, source, display_name, email, notes, stage, interview_starts_at, interview_ends_at, hired_employee_id, hired_at, erased_at, created_at, updated_at, created_by)
       VALUES
         ($1, $2, $7, $8, 'direct', $9, 'secret1@cand.test', $10, 'screening', NULL, NULL, NULL, NULL, NULL, $11, $11, $15),
         ($1, $3, $7, $8, 'direct', 'Cand Scorecard', 'secret2@cand.test', NULL, 'interview', $12, $13, NULL, NULL, NULL, $11, $11, $15),
         ($1, $4, $7, $8, 'direct', 'Cand Offer', 'secret3@cand.test', NULL, 'offer', NULL, NULL, NULL, NULL, NULL, $11, $11, $15),
         ($1, $5, $7, $8, 'direct', 'Cand Hired', NULL, NULL, 'hired', NULL, NULL, $14, pg_catalog.now(), NULL, $11, pg_catalog.now(), $15),
         ($1, $6, $7, $8, 'direct', 'Cand Erased', NULL, NULL, 'applied', NULL, NULL, NULL, NULL, pg_catalog.now(), $11, pg_catalog.now(), $15)`,
      [orgId, candStalled, candScorecard, candOffer, candHired, candErased, entityId, openingId, candidateName1, candidateNote1, tenDaysAgo, fiftyHoursAgo, fortyEightHoursAgo, empId, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.job_offer
         (org_id, id, legal_entity_id, candidate_id, opening_id, job_title, offered_base_wage, start_on, expires_on, status, created_by)
       VALUES
         ($1, $2, $3, $4, $5, 'Secret Offer Title', 25000000, '2026-11-01'::date, $6::date, 'sent', $7)`,
      [orgId, randomUUID(), entityId, candOffer, openingId, offerExpiryIso, owner],
    );

    const res1 = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'contractors_and_recruiting_pipeline_pack', month, stageTasks: true, language: 'vi' },
      { actor: asUser(admin), orgId, idempotencyKey: `hr-vy-ctv-c1-${randomUUID().slice(0, 8)}` },
    );
    expect(res1.pack.kind).toBe('contractors_and_recruiting_pipeline_pack');
    expect(res1.autoApproved).toBe(0);
    expect(res1.autoTerminated).toBe(0);
    expect(res1.outboundSendsCreated).toBe(0);
    expect(res1.requiresHumanApproval).toBe(true);
    expect(res1.stagedTaskIds).toHaveLength(1);
    const json1 = JSON.stringify(res1);
    for (const forbidden of [
      contractorName1,
      contractorName2,
      contractorName3,
      candidateName1,
      candidateNote1,
      'Secret Senior Dev Role',
      'Secret Offer Title',
      'secret1@cand.test',
      '10000000',
      '60000000',
      '25000000',
      c1,
      candStalled,
      candOffer,
    ]) {
      expect(json1).not.toContain(forbidden);
    }

    // Staged org-visible task must be strictly generic zero-count reminder.
    const taskRow = (
      await adminPool.query<{ title: string; description: string }>(
        `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 AND id = $2`,
        [orgId, res1.stagedTaskIds[0]],
      )
    ).rows[0]!;
    expect(taskRow.title).not.toMatch(/\d/);
    expect(taskRow.description).not.toMatch(/\d/);

    if (res1.pack.kind === 'contractors_and_recruiting_pipeline_pack') {
      expect(res1.pack.contractors.activeContractorsCount).toBe(3);
      expect(res1.pack.contractors.missingTaxCodeCount).toBe(1);
      expect(res1.pack.contractors.activeCommitment08Count).toBe(1);
      expect(res1.pack.contractors.missingCommitment08Count).toBe(2);
      expect(res1.pack.contractors.missingCommitment08WithUnpaidCount).toBe(2);
      expect(res1.pack.contractors.erasedContractorsExcludedCount).toBe(1);
      expect(res1.pack.contractors.qtt052.available).toBe(true);
      expect(res1.pack.contractors.qtt052.contractorCount).toBe(2);
      expect(res1.pack.contractors.qtt052.approvedOrPaidPayoutCount).toBe(2);
      expect(res1.pack.contractors.payouts.pending.suppressed).toBe(true);
      expect(res1.pack.contractors.payouts.pending.grossAmount).toBeNull();
      expect(res1.pack.contractors.payouts.pending.pitAmount).toBeNull();
      expect(res1.pack.contractors.payouts.pending.netAmount).toBeNull();
      expect(res1.pack.contractors.payouts.approvedUnpaid.suppressed).toBe(false);
      expect(res1.pack.contractors.payouts.approvedUnpaid.grossAmount).toBe('50000000');
      expect(res1.pack.contractors.payouts.approvedUnpaid.pitAmount).toBe('5000000');
      expect(res1.pack.contractors.payouts.approvedUnpaid.netAmount).toBe('45000000');
      expect(res1.pack.contractors.payouts.totalUnpaid.suppressed).toBe(true);
      expect(res1.pack.contractors.payouts.totalUnpaid.grossAmount).toBeNull();

      expect(res1.pack.recruiting.openRolesCount).toBe(1);
      expect(res1.pack.recruiting.slaOverdueStagesCount).toBeGreaterThanOrEqual(1);
      expect(res1.pack.recruiting.overdueScorecardsCount).toBe(1);
      expect(res1.pack.recruiting.expiringOffersCount).toBe(1);
      expect(res1.pack.recruiting.erasedExcludedCount).toBe(1);
      expect(res1.pack.recruiting.timeToHire.sampleSize).toBe(1);
      expect(res1.pack.recruiting.timeToHire.suppressed).toBe(true);
      expect(res1.pack.recruiting.timeToHire.avgDays).toBeNull();
    }

    // Verify payout statuses remained untouched (zero auto-payout / zero side effects).
    const statusRows = (
      await adminPool.query<{ id: string; status: string }>(
        `SELECT id, status FROM ludy_hr.contractor_payout WHERE org_id = $1 ORDER BY id`,
        [orgId],
      )
    ).rows;
    expect(statusRows.find((r) => r.id === pDraft1)?.status).toBe('draft');
    expect(statusRows.find((r) => r.id === pApp1)?.status).toBe('approved');
    expect(statusRows.find((r) => r.id === pApp2)?.status).toBe('approved');

    // Case 2: 2 draft contractors where ONLY c2 has pit > 0 -> pending & totalUnpaid MUST suppress!
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor_payout
         (org_id, id, legal_entity_id, contractor_id, payout_month, payout_date, description, cost_function,
          gross_amount, pit_rate, pit_amount, net_amount, status, payment_method, currency, localization_pack, created_by)
       VALUES
         ($1, $2, $3, $4, $5, '2026-10-08'::date, 'Beta Draft PIT', 'admin', 15000000, 0.1, 1500000, 13500000, 'draft', 'bank', 'VND', 'vn', $6)`,
      [orgId, randomUUID(), entityId, c2, month, owner],
    );
    const res2 = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'contractors_and_recruiting_pipeline_pack', month },
      { actor: asUser(owner), orgId, idempotencyKey: `hr-vy-ctv-c2-${randomUUID().slice(0, 8)}` },
    );
    if (res2.pack.kind === 'contractors_and_recruiting_pipeline_pack') {
      expect(res2.pack.contractors.payouts.pending.contractorCount).toBe(2);
      expect(res2.pack.contractors.payouts.pending.suppressed).toBe(true);
      expect(res2.pack.contractors.payouts.pending.pitAmount).toBeNull();
      expect(res2.pack.contractors.payouts.totalUnpaid.suppressed).toBe(true);
      expect(res2.pack.contractors.payouts.approvedUnpaid.suppressed).toBe(false);
    }
    expect(JSON.stringify(res2)).not.toContain('1500000');
    expect(JSON.stringify(res2)).not.toContain('15000000');

    // Case 2b: Cross-year unpaid payouts (2025/2027) must not skew 2026 pack totals,
    // split-payout alerts, other-currency counts, truncation, or suppression thresholds (#14339).
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor_payout
         (org_id, id, legal_entity_id, contractor_id, payout_month, payout_date, description, cost_function,
          gross_amount, pit_rate, pit_amount, net_amount, split_payment_warning, status, approved_by, approved_at, payment_method, currency, localization_pack, created_by)
       VALUES
         ($1, $2, $5, $6, '2025-12', '2025-12-20'::date, 'Prior-year Approved Split', 'admin', 40000000, 0.1, 4000000, 36000000, true, 'approved', $9, pg_catalog.now(), 'bank', 'VND', 'vn', $9),
         ($1, $3, $5, $8, '2027-01', '2027-01-10'::date, 'Next-year Draft VND', 'admin', 25000000, 0.1, 2500000, 22500000, false, 'draft', NULL, NULL, 'bank', 'VND', 'vn', $9),
         ($1, $4, $5, $7, '2027-01', '2027-01-15'::date, 'Next-year Draft USD', 'admin', 500, 0, 0, 500, false, 'draft', NULL, NULL, 'bank', 'USD', 'vn', $9)`,
      [orgId, randomUUID(), randomUUID(), randomUUID(), entityId, c1, c2, c3, owner],
    );
    const resYearScoped = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'contractors_and_recruiting_pipeline_pack', month },
      { actor: asUser(owner), orgId, idempotencyKey: `hr-vy-ctv-yr-${randomUUID().slice(0, 8)}` },
    );
    expect(resYearScoped.pack.kind).toBe('contractors_and_recruiting_pipeline_pack');
    if (resYearScoped.pack.kind === 'contractors_and_recruiting_pipeline_pack') {
      expect(resYearScoped.pack.contractors.payouts.pending.payoutCount).toBe(2);
      expect(resYearScoped.pack.contractors.payouts.pending.contractorCount).toBe(2);
      expect(resYearScoped.pack.contractors.payouts.pending.suppressed).toBe(true);
      expect(resYearScoped.pack.contractors.payouts.pending.pitAmount).toBeNull();
      expect(resYearScoped.pack.contractors.payouts.approvedUnpaid.payoutCount).toBe(2);
      expect(resYearScoped.pack.contractors.payouts.approvedUnpaid.suppressed).toBe(false);
      expect(resYearScoped.pack.contractors.payouts.approvedUnpaid.grossAmount).toBe('50000000');
      expect(resYearScoped.pack.contractors.payouts.approvedUnpaid.pitAmount).toBe('5000000');
      expect(resYearScoped.pack.contractors.payouts.approvedUnpaid.netAmount).toBe('45000000');
      expect(resYearScoped.pack.contractors.payouts.totalUnpaid.payoutCount).toBe(4);
      expect(resYearScoped.pack.contractors.payouts.totalUnpaid.suppressed).toBe(true);
      expect(resYearScoped.pack.contractors.splitPaymentWarningPayoutCount).toBe(0);
      expect(resYearScoped.pack.contractors.otherCurrencyUnpaidPayoutCount).toBe(0);
      expect(resYearScoped.pack.truncated).toBe(false);
    }
    const jsonYearScoped = JSON.stringify(resYearScoped);
    expect(jsonYearScoped).not.toContain('40000000');
    expect(jsonYearScoped).not.toContain('90000000');
    expect(jsonYearScoped).not.toContain('25000000');

    // Case 3: Member blocked (403), MCP blocked (403), cross-org legal entity blocked (404).
    await expect(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'contractors_and_recruiting_pipeline_pack', month },
        { actor: asUser(member), orgId, idempotencyKey: `hr-vy-ctv-mem-${randomUUID().slice(0, 8)}` },
      ),
    ).rejects.toMatchObject({ status: 403 });
    const companyGrantId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
       VALUES ($1, $2, $3, $4, 'Vy MCP', 'client.example.com', ARRAY['ludy.read'], $5, now(), now() + interval '30 days', $3, 'company')`,
      [orgId, companyGrantId, owner, `client-${companyGrantId}`, `oauth-${companyGrantId}`],
    );
    await expect(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'contractors_and_recruiting_pipeline_pack', month },
        {
          actor: {
            ...asUser(owner),
            mcp: {
              grantId: companyGrantId,
              clientId: `client-${companyGrantId}`,
              clientName: 'Vy MCP',
              scopes: ['ludy.read'],
              kind: 'company' as const,
            },
          },
          orgId,
          idempotencyKey: `hr-vy-ctv-mcp-${randomUUID().slice(0, 8)}`,
        },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    await expect(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'contractors_and_recruiting_pipeline_pack', month, legalEntityId: otherEntityId },
        { actor: asUser(owner), orgId, idempotencyKey: `hr-vy-ctv-xorg-${randomUUID().slice(0, 8)}` },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // Case 4: Global pack zeroes out VN-specific 08/CK-TNCN counts.
    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET localization_pack = 'global', base_currency = 'USD' WHERE org_id = $1`,
      [otherOrgId],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor
         (org_id, id, legal_entity_id, display_name, residency_status, has_tax_code, status, created_by)
       VALUES
         ($1, $2, $3, 'Global CTV', 'resident', false, 'active', $4)`,
      [otherOrgId, randomUUID(), otherEntityId, otherOwner],
    );
    const resGlobal = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'contractors_and_recruiting_pipeline_pack', month },
      { actor: asUser(otherOwner), orgId: otherOrgId, idempotencyKey: `hr-vy-ctv-glob-${randomUUID().slice(0, 8)}` },
    );
    if (resGlobal.pack.kind === 'contractors_and_recruiting_pipeline_pack') {
      expect(resGlobal.pack.isGlobalPack).toBe(true);
      expect(resGlobal.pack.currency).toBe('USD');
      expect(resGlobal.pack.contractors.missingCommitment08Count).toBe(0);
      expect(resGlobal.pack.contractors.activeCommitment08Count).toBe(0);
      expect(resGlobal.pack.contractors.missingTaxCodeCount).toBe(1);
      expect(resGlobal.pack.contractors.qtt052.available).toBe(false);
    }
  });

  it('runs offboarding_expenses_and_commission_pack (#11) with PDPL k-anonymity, complementary suppression, #13735 undisclosed exit exclusion, RBAC, and zero PII (#14336)', async () => {
    const db = createDb(appPool);
    const owner = await upsertIdentity(db, {
      issuer: 'hr-vy-oec',
      subject: `owner-${randomUUID()}`,
      email: `owner-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });
    const admin = await upsertIdentity(db, {
      issuer: 'hr-vy-oec',
      subject: `admin-${randomUUID()}`,
      email: `admin-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });
    const member = await upsertIdentity(db, {
      issuer: 'hr-vy-oec',
      subject: `member-${randomUUID()}`,
      email: `member-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });
    const otherOwner = await upsertIdentity(db, {
      issuer: 'hr-vy-oec',
      subject: `other-${randomUUID()}`,
      email: `other-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });

    const { orgId } = await createOrg(rt, asUser(owner), 'Vy Pack11 Org');
    const { orgId: otherOrgId } = await createOrg(rt, asUser(otherOwner), 'Vy Pack11 Other Org');
    const entityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY created_at ASC LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;
    const otherEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY created_at ASC LIMIT 1`,
        [otherOrgId],
      )
    ).rows[0]!.id;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member')`,
      [orgId, admin, member],
    );

    const month = '2026-10';
    const eExit1 = randomUUID();
    const eExitUndisclosed = randomUUID();
    const eExitErased = randomUUID();
    const eStaff1 = randomUUID();
    const eStaff2 = randomUUID();
    const secretVendor = 'Secret Grab Vendor XYZ';
    const secretInvoice = 'INV-SECRET-9988';
    const secretNote = 'Private receipt memo ABC';

    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee
         (org_id, id, legal_entity_id, display_name, status, ended_on, erased_at, tax_code_sealed, national_id_sealed, insurance_number_sealed, created_by)
       VALUES
         ($1, $2, $7, 'Secret Exit Alpha', 'ended', '2026-10-15'::date, NULL, NULL, 'ludy:s1:00000000-0000-4000-8000-000000000001:id1', NULL, $8),
         ($1, $3, $7, 'Secret Exit Undisclosed', 'active', NULL, NULL, 'ludy:s1:00000000-0000-4000-8000-000000000002:taxu', NULL, 'ludy:s1:00000000-0000-4000-8000-000000000002:bhxhu', $8),
         ($1, $4, $7, 'Erased Exit', 'ended', '2010-01-01'::date, pg_catalog.now(), NULL, NULL, NULL, $8),
         ($1, $5, $7, 'Secret Staff Beta', 'active', NULL, NULL, 'ludy:s1:00000000-0000-4000-8000-000000000003:taxb', NULL, 'ludy:s1:00000000-0000-4000-8000-000000000003:bhxhb', $8),
         ($1, $6, $7, 'Secret Staff Gamma', 'active', NULL, NULL, 'ludy:s1:00000000-0000-4000-8000-000000000004:taxg', NULL, 'ludy:s1:00000000-0000-4000-8000-000000000004:bhxhg', $8)`,
      [orgId, eExit1, eExitUndisclosed, eExitErased, eStaff1, eStaff2, entityId, owner],
    );

    // Seed offboarding task + non-sensitive & sensitive exit journey items for disclosed exit and undisclosed exit.
    await adminPool.query(
      `INSERT INTO ludy_hr.offboarding_task (org_id, id, legal_entity_id, employee_id, title, category, status, created_by)
       VALUES
         ($1, $2, $3, $4, 'Return laptop', 'asset', 'pending', $6),
         ($1, $5, $3, $7, 'Undisclosed exit task', 'handover', 'pending', $6)`,
      [orgId, randomUUID(), entityId, eExit1, randomUUID(), owner, eExitUndisclosed],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_journey_item
         (org_id, id, legal_entity_id, employee_id, journey_kind, milestone, category, title, owner_role, status, is_sensitive, created_by)
       VALUES
         ($1, $2, $5, $6, 'exit', 'exit', 'knowledge_transfer', 'Public handover', 'hr', 'pending', false, $8),
         ($1, $3, $5, $6, 'exit', 'exit', 'offboarding_admin', 'Sensitive HR note', 'hr', 'pending', true, $8),
         ($1, $4, $5, $7, 'exit', 'exit', 'knowledge_transfer', 'Undisclosed handover', 'hr', 'pending', false, $8)`,
      [orgId, randomUUID(), randomUUID(), randomUUID(), entityId, eExit1, eExitUndisclosed, owner],
    );

    // Seed staff expense policy (soft cap 1M) and claims:
    // - eStaff1: 1 submitted claim (1.1M, duplicate invoice tuple with eStaff2, missing VAT)
    // - eStaff2: 1 approved unsettled claim (1.1M, same invoice tuple & date)
    // - eExit1: 1 approved unsettled claim (0.5M) so approvedUnsettled has k = 2 and stays visible
    // - eExitErased: 1 draft claim (must be excluded and counted in erasedExcludedCount)
    await adminPool.query(
      `INSERT INTO ludy_hr.staff_expense_policy
         (org_id, id, legal_entity_id, work_location_id, category, monthly_soft_cap_vnd, vat_invoice_threshold_vnd, require_receipt, active, created_by)
       VALUES ($1, $2, $3, NULL, 'transport_grab', 1000000, 200000, false, true, $4)`,
      [orgId, randomUUID(), entityId, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.staff_expense_claim
         (org_id, id, legal_entity_id, employee_id, category, expense_on, amount, vendor_name, invoice_number, has_vat_invoice, description, status, created_by)
       VALUES
         ($1, $2, $6, $7, 'transport_grab', '2026-10-10'::date, 1100000, $10, $11, false, $12, 'submitted', $13),
         ($1, $3, $6, $8, 'transport_grab', '2026-10-10'::date, 1100000, $10, $11, true, $12, 'approved', $13),
         ($1, $4, $6, $9, 'transport_grab', '2026-10-11'::date, 500000, NULL, NULL, true, NULL, 'approved', $13),
         ($1, $5, $6, $14, 'transport_grab', '2026-10-12'::date, 300000, NULL, NULL, false, NULL, 'draft', $13)`,
      [orgId, randomUUID(), randomUUID(), randomUUID(), randomUUID(), entityId, eStaff1, eStaff2, eExit1, secretVendor, secretInvoice, secretNote, owner, eExitErased],
    );

    // Seed sales commission lines:
    // - eStaff1: 1 draft clawback (-500000) -> solo, suppressed
    // - eStaff1 & eStaff2: 2 approved unsynced commissions (+3000000, +4000000) -> k = 2, visible
    // - eExitErased: 1 draft commission (+2000000) -> excluded, counted in erasedExcludedCount
    await adminPool.query(
      `INSERT INTO ludy_hr.commission_statement_line
         (org_id, id, legal_entity_id, period_month, employee_id, line_kind, source_kind, settlement_state, split_pct, eligible_revenue_vnd, effective_rate_pct, commission_amount_vnd, status, note, created_by)
       VALUES
         ($1, $2, $6, $9, $7, 'clawback', 'manual_batch', 'manual', 100, 0, 0, -500000, 'draft', 'Secret clawback note', $10),
         ($1, $3, $6, $9, $7, 'commission', 'manual_batch', 'manual', 100, 30000000, 10, 3000000, 'approved', 'Secret comm note', $10),
         ($1, $4, $6, $9, $8, 'commission', 'manual_batch', 'manual', 100, 40000000, 10, 4000000, 'approved', 'Secret comm note 2', $10),
         ($1, $5, $6, $9, $11, 'commission', 'manual_batch', 'manual', 100, 20000000, 10, 2000000, 'draft', NULL, $10)`,
      [orgId, randomUUID(), randomUUID(), randomUUID(), randomUUID(), entityId, eStaff1, eStaff2, month, owner, eExitErased],
    );

    // Seed a second legal entity inside the SAME org with an identical duplicate invoice claim
    // (must NOT leak into entityId's duplicateFlaggedCount).
    const secondEntityId = randomUUID();
    const eOtherLe = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, tax_code, is_default, created_by)
       VALUES ($1, $2, 'Second Entity', 'company', '0109998887', false, $3)`,
      [orgId, secondEntityId, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES ($1, $2, $3, 'Other LE Staff', 'active', $4)`,
      [orgId, eOtherLe, secondEntityId, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.staff_expense_claim
         (org_id, id, legal_entity_id, employee_id, category, expense_on, amount, vendor_name, invoice_number, has_vat_invoice, status, created_by)
       VALUES ($1, $2, $3, $4, 'transport_grab', '2026-10-10'::date, 1100000, $5, $6, true, 'approved', $7)`,
      [orgId, randomUUID(), secondEntityId, eOtherLe, secretVendor, secretInvoice, owner],
    );

    // Seed an open salary advance for eExit1 to verify Settlement Hub blocker parity.
    await adminPool.query(
      `INSERT INTO ludy_hr.salary_advance_request
         (org_id, id, legal_entity_id, employee_id, month, amount, status, created_by)
       VALUES ($1, $2, $3, $4, '2026-10', 1000000, 'approved', $5)`,
      [orgId, randomUUID(), entityId, eExit1, owner],
    );

    const res = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'offboarding_expenses_and_commission_pack', month, legalEntityId: entityId, stageTasks: true, language: 'vi' },
      { actor: asUser(admin), orgId, idempotencyKey: `hr-vy-oec-${randomUUID().slice(0, 8)}` },
    );

    expect(res.pack.kind).toBe('offboarding_expenses_and_commission_pack');
    expect(res.autoApproved).toBe(0);
    expect(res.autoTerminated).toBe(0);
    expect(res.outboundSendsCreated).toBe(0);
    expect(res.requiresHumanApproval).toBe(true);
    expect(res.stagedTaskIds).toHaveLength(1);

    const json = JSON.stringify(res);
    for (const forbidden of [
      'Secret Exit Alpha',
      'Secret Exit Undisclosed',
      'Secret Staff Beta',
      'Secret Staff Gamma',
      secretVendor,
      secretInvoice,
      secretNote,
      'Secret clawback note',
      'Secret comm note',
      '1100000',
      '500000',
      '3000000',
      '4000000',
      eExit1,
      eExitUndisclosed,
      eStaff1,
      eStaff2,
    ]) {
      expect(json).not.toContain(forbidden);
    }

    // Generic zero-count reminder only.
    const taskRow = (
      await adminPool.query<{ title: string; description: string }>(
        `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 AND id = $2`,
        [orgId, res.stagedTaskIds[0]],
      )
    ).rows[0]!;
    expect(taskRow.title).not.toMatch(/\d/);
    expect(taskRow.description).not.toMatch(/\d/);

    if (res.pack.kind === 'offboarding_expenses_and_commission_pack') {
      // Offboarding: strictly 1 disclosed exit (undisclosed exit & erased exit excluded; sensitive journey excluded).
      expect(res.pack.offboarding.employeeCount).toBe(1);
      expect(res.pack.offboarding.erasedExcludedCount).toBe(0);
      expect(res.pack.offboarding.settlementSuppressed).toBe(true);
      expect(res.pack.offboarding.estimatedFinalPayNet).toBeNull();
      expect(res.pack.offboarding.pendingTasksCount).toBe(1);
      expect(res.pack.offboarding.pendingExitJourneyItemsCount).toBe(1);
      expect(res.pack.offboarding.openSalaryAdvancesCount).toBe(1);
      expect(res.pack.offboarding.unconfirmedTimesheetsCount).toBe(0);
      expect(res.pack.offboarding.cert03EligibleCount).toBe(1);
      expect(res.pack.offboarding.d02NeedsInsuranceNoCount).toBe(1);

      // Staff expenses: submitted solo -> suppressed; totalActive -> complementarily suppressed; approvedUnsettled k=2 -> visible.
      // Cross-LE duplicate in secondEntityId must NOT leak into entityId's count (stays 2).
      expect(res.pack.staffExpenses.erasedExcludedCount).toBe(1);
      expect(res.pack.staffExpenses.missingVatAboveThresholdCount).toBe(1);
      expect(res.pack.staffExpenses.duplicateFlaggedCount).toBe(2);
      expect(res.pack.staffExpenses.invoiceTupleDuplicateCount).toBe(2);
      expect(res.pack.staffExpenses.softCapsSuppressed).toBe(false);
      expect(res.pack.staffExpenses.softCapExceededCount).toBe(1);
      expect(res.pack.staffExpenses.buckets.submitted.suppressed).toBe(true);
      expect(res.pack.staffExpenses.buckets.submitted.amount).toBeNull();
      expect(res.pack.staffExpenses.buckets.approvedUnsettled.suppressed).toBe(false);
      expect(res.pack.staffExpenses.buckets.approvedUnsettled.amount).toBe('1600000');
      expect(res.pack.staffExpenses.buckets.totalActive.suppressed).toBe(true);
      expect(res.pack.staffExpenses.buckets.totalActive.amount).toBeNull();

      // Sales commissions: draftClawback solo -> suppressed; approvedUnsynced & totalApproved k=2 -> visible.
      expect(res.pack.salesCommissions.erasedExcludedCount).toBe(1);
      expect(res.pack.salesCommissions.clawbackDraftCount).toBe(1);
      expect(res.pack.salesCommissions.buckets.draftClawback.suppressed).toBe(true);
      expect(res.pack.salesCommissions.buckets.draftClawback.amount).toBeNull();
      expect(res.pack.salesCommissions.buckets.approvedUnsynced.suppressed).toBe(false);
      expect(res.pack.salesCommissions.buckets.approvedUnsynced.amount).toBe('7000000');
      expect(res.pack.salesCommissions.buckets.totalApproved.suppressed).toBe(false);
      expect(res.pack.salesCommissions.buckets.totalApproved.amount).toBe('7000000');

      // Draft task counts must NOT double-count blocked offboarding gaps or exceeded soft caps.
      expect(res.draftTasks.find((t) => t.key === 'offboarding.settlement_review')?.count).toBe(1);
      expect(res.draftTasks.find((t) => t.key === 'staff_expenses.review')?.count).toBe(7);
    }

    // Non-VND (USD) tenant formats staffExpenses with 2 decimals while keeping salesCommissions in VND integers.
    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET localization_pack = 'global', base_currency = 'USD' WHERE org_id = $1`,
      [otherOrgId],
    );
    const usdEmp1 = randomUUID();
    const usdEmp2 = randomUUID();
    const usdLeaver = randomUUID();
    const usdRunId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, ended_on, created_by)
       VALUES
         ($1, $2, $5, 'USD Staff 1', 'active', NULL, $6),
         ($1, $3, $5, 'USD Staff 2', 'active', NULL, $6),
         ($1, $4, $5, 'USD Leaver', 'ended', '2026-10-15'::date, $6)`,
      [otherOrgId, usdEmp1, usdEmp2, usdLeaver, otherEntityId, otherOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, created_by)
       VALUES ($1, $2, $3, $4, '2025-01-01'::date, 'indefinite', 'I', 3000.00, $5)`,
      [otherOrgId, randomUUID(), otherEntityId, usdLeaver, otherOwner],
    );
    // Record full annual leave taken so unused leave is 0 and global severance stays 0 (no VN severance / D02 / 03/TNCN blockers).
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_leave_entry
         (org_id, id, legal_entity_id, employee_id, month, kind, days, approved, created_by)
       VALUES ($1, $2, $3, $4, '2026-10', 'annual_leave', 12, true, $5)`,
      [otherOrgId, randomUUID(), otherEntityId, usdLeaver, otherOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_run (org_id, id, legal_entity_id, month, status, working_days, created_by)
       VALUES ($1, $2, $3, $4, 'draft', 22, $5)`,
      [otherOrgId, usdRunId, otherEntityId, month, otherOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_line
         (org_id, id, legal_entity_id, run_id, employee_id, kind, status, gross, employee_insurance, employer_insurance, union_fee, taxable_income, pit, net, employer_cost, inputs, created_by)
       VALUES ($1, $2, $3, $4, $5, 'pay', 'calculated', 3000.00, 0, 0, 0, 3000.00, 0, 3000.00, 3000.00, '{}'::jsonb, $6)`,
      [otherOrgId, randomUUID(), otherEntityId, usdRunId, usdLeaver, otherOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.staff_expense_claim
         (org_id, id, legal_entity_id, employee_id, category, expense_on, amount, has_vat_invoice, status, created_by)
       VALUES
         ($1, $2, $4, $5, 'transport_grab', '2026-10-10'::date, 12.50, false, 'submitted', $7),
         ($1, $3, $4, $6, 'transport_grab', '2026-10-11'::date, 7.25, false, 'submitted', $7)`,
      [otherOrgId, randomUUID(), randomUUID(), otherEntityId, usdEmp1, usdEmp2, otherOwner],
    );
    const resUsd = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'offboarding_expenses_and_commission_pack', month },
      { actor: asUser(otherOwner), orgId: otherOrgId, idempotencyKey: `hr-vy-oec-usd-${randomUUID().slice(0, 8)}` },
    );
    if (resUsd.pack.kind === 'offboarding_expenses_and_commission_pack') {
      expect(resUsd.pack.isGlobalPack).toBe(true);
      expect(resUsd.pack.currency).toBe('USD');
      expect(resUsd.pack.offboarding.employeeCount).toBe(1);
      expect(resUsd.pack.offboarding.readyCount).toBe(1);
      expect(resUsd.pack.offboarding.blockedCount).toBe(0);
      expect(resUsd.pack.offboarding.unsyncedSettlementCount).toBe(0);
      expect(resUsd.pack.offboarding.cert03IssuedCount).toBe(0);
      expect(resUsd.pack.offboarding.cert03EligibleCount).toBe(0);
      expect(resUsd.pack.offboarding.cert03MissingTaxCodeCount).toBe(0);
      expect(resUsd.pack.offboarding.d02ReadyCount).toBe(0);
      expect(resUsd.pack.offboarding.d02NeedsInsuranceNoCount).toBe(0);
      expect(resUsd.pack.offboarding.d02ReportedCount).toBe(0);
      expect(resUsd.pack.staffExpenses.buckets.submitted.amount).toBe('19.75');
      expect(resUsd.pack.staffExpenses.missingVatAboveThresholdCount).toBe(0);
    }

    // RBAC: member 403, MCP 403, cross-org legal entity 404.
    await expect(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'offboarding_expenses_and_commission_pack', month },
        { actor: asUser(member), orgId, idempotencyKey: `hr-vy-oec-mem-${randomUUID().slice(0, 8)}` },
      ),
    ).rejects.toMatchObject({ status: 403 });

    const companyGrantId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
       VALUES ($1, $2, $3, $4, 'Vy MCP', 'client.example.com', ARRAY['ludy.read'], $5, now(), now() + interval '30 days', $3, 'company')`,
      [orgId, companyGrantId, owner, `client-${companyGrantId}`, `oauth-${companyGrantId}`],
    );
    await expect(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'offboarding_expenses_and_commission_pack', month },
        {
          actor: {
            ...asUser(owner),
            mcp: {
              grantId: companyGrantId,
              clientId: `client-${companyGrantId}`,
              clientName: 'Vy MCP',
              scopes: ['ludy.read'],
              kind: 'company' as const,
            },
          },
          orgId,
          idempotencyKey: `hr-vy-oec-mcp-${randomUUID().slice(0, 8)}`,
        },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    await expect(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'offboarding_expenses_and_commission_pack', month, legalEntityId: otherEntityId },
        { actor: asUser(owner), orgId, idempotencyKey: `hr-vy-oec-xorg-${randomUUID().slice(0, 8)}` },
      ),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('runs certificates_and_discipline_compliance_pack (#12) with PDPL k-anonymity, erased exclusion, RBAC, and zero PII (#14414)', async () => {
    const db = createDb(appPool);
    const owner = await upsertIdentity(db, {
      issuer: 'hr-vy-cd',
      subject: `owner-${randomUUID()}`,
      email: `owner-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });
    const admin = await upsertIdentity(db, {
      issuer: 'hr-vy-cd',
      subject: `admin-${randomUUID()}`,
      email: `admin-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });
    const member = await upsertIdentity(db, {
      issuer: 'hr-vy-cd',
      subject: `member-${randomUUID()}`,
      email: `member-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });
    const otherOwner = await upsertIdentity(db, {
      issuer: 'hr-vy-cd',
      subject: `other-${randomUUID()}`,
      email: `other-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });

    const { orgId } = await createOrg(rt, asUser(owner), 'Vy Pack12 Suppressed Org');
    const { orgId: org2Id } = await createOrg(rt, asUser(otherOwner), 'Vy Pack12 Aggregate Org');
    const entityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY created_at ASC LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;
    const entity2Id = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY created_at ASC LIMIT 1`,
        [org2Id],
      )
    ).rows[0]!.id;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member')`,
      [orgId, admin, member],
    );

    const todayVn = vietnamToday(new Date());
    const e1 = randomUUID();
    const e2 = randomUUID();
    const e3 = randomUUID();
    const eErased = randomUUID();

    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee
         (org_id, id, legal_entity_id, display_name, status, ended_on, erased_at, created_by)
       VALUES
         ($1, $2, $6, 'Secret Cert Emp One', 'active', NULL, NULL, $7),
         ($1, $3, $6, 'Secret Cert Emp Two', 'active', NULL, NULL, $7),
         ($1, $4, $6, 'Secret Cert Emp Three', 'active', NULL, NULL, $7),
         ($1, $5, $6, 'Erased Cert Emp', 'ended', '2010-01-01'::date, NULL, $7)`,
      [orgId, e1, e2, e3, eErased, entityId, owner],
    );

    const secretIssuer = 'Secret Issuer Agency XYZ';
    const secretCertNo = 'CERT-NO-998877';
    const secretCertNote = 'Private cert memo ABC';
    const secretDiscTitle = 'Private Discipline Title';
    const secretDiscSummary = 'Confidential Art 122 reason';
    const secretHearingRef = 'HEARING-REF-SECRET-42';

    // Org 1 (PDPL suppression test):
    // - e1: 1 expired mandatory safety_atld certificate (solo expired & solo safety_atld -> suppressed!)
    // - e2: 1 expiring in 15d fire_pccc certificate (solo expiring30d -> suppressed!)
    // - e3: 1 expiring in 45d fire_pccc certificate (expiring60d has 2 emps, expiring30d has 1 -> complementary suppressed!)
    // - e2: 1 in_progress training (must NOT be counted as expired/expiring)
    // - eErased: 1 valid cert -> excluded, counted in erasedExcludedCount
    // - e1: 1 renewed cert (excluded)
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_certificate
         (org_id, id, legal_entity_id, employee_id, category, record_kind, completion_status, is_mandatory, title, issuer, certificate_no, issued_on, expires_on, note, status, created_by)
       VALUES
         ($1, $2, $8, $9, 'safety_atld', 'certificate', 'completed', true, 'Secret ATLD', $13, $14, $16::date, $17::date, $15, 'valid', $20),
         ($1, $3, $8, $10, 'fire_pccc', 'certificate', 'completed', false, 'Secret PCCC 1', $13, NULL, $16::date, $18::date, NULL, 'valid', $20),
         ($1, $4, $8, $11, 'fire_pccc', 'certificate', 'completed', false, 'Secret PCCC 2', $13, NULL, $16::date, $19::date, NULL, 'valid', $20),
         ($1, $5, $8, $10, 'training_course', 'training', 'in_progress', false, 'In Progress Course', NULL, NULL, $16::date, $17::date, NULL, 'valid', $20),
         ($1, $6, $8, $12, 'training_course', 'training', 'completed', false, 'Erased Training', NULL, NULL, $16::date, $17::date, NULL, 'valid', $20),
         ($1, $7, $8, $9, 'safety_atld', 'certificate', 'completed', true, 'Old Renewed', NULL, NULL, $16::date, $17::date, NULL, 'renewed', $20)`,
      [
        orgId,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        entityId,
        e1,
        e2,
        e3,
        eErased,
        secretIssuer,
        secretCertNo,
        secretCertNote,
        addDaysIso(todayVn, -400),
        addDaysIso(todayVn, -10),
        addDaysIso(todayVn, 15),
        addDaysIso(todayVn, 45),
        owner,
      ],
    );

    // Org 1 discipline:
    // - e1: 1 active khien_trach with expunged_after_on = NULL issued 120d ago (computeDisciplineExpungedAfterOn -> overdue!)
    //   and missing hearing_held_on/hearing_reference -> solo active employee so ALL discipline counts suppressed & byForm empty!
    // - eErased: 1 active discipline -> inserted before setting erased_at (insert guard), excluded & counted in erasedExcludedCount
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_recognition_discipline
         (org_id, id, legal_entity_id, employee_id, entry_kind, discipline_form, title, summary, issued_on, hearing_held_on, hearing_reference, expunged_after_on, status, recorded_by)
       VALUES
         ($1, $2, $4, $5, 'discipline', 'khien_trach', $7, $8, $10::date, NULL, $9, NULL, 'active', $11),
         ($1, $3, $4, $6, 'discipline', 'khien_trach', 'Erased disc', NULL, $10::date, NULL, NULL, NULL, 'active', $11)`,
      [
        orgId,
        randomUUID(),
        randomUUID(),
        entityId,
        e1,
        eErased,
        secretDiscTitle,
        secretDiscSummary,
        secretHearingRef,
        addDaysIso(todayVn, -120),
        owner,
      ],
    );
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET erased_at = pg_catalog.now() WHERE org_id = $1 AND id = $2`,
      [orgId, eErased],
    );

    const res = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'certificates_and_discipline_compliance_pack',
        legalEntityId: entityId,
        horizonDays: 60,
        stageTasks: true,
        language: 'vi',
      },
      { actor: asUser(admin), orgId, idempotencyKey: `hr-vy-cd-sup-${randomUUID().slice(0, 8)}` },
    );

    expect(res.pack.kind).toBe('certificates_and_discipline_compliance_pack');
    expect(res.autoApproved).toBe(0);
    expect(res.autoTerminated).toBe(0);
    expect(res.outboundSendsCreated).toBe(0);
    expect(res.requiresHumanApproval).toBe(true);
    expect(res.stagedTaskIds).toHaveLength(1);

    const json = JSON.stringify(res);
    for (const forbidden of [
      'Secret Cert Emp One',
      'Secret Cert Emp Two',
      'Secret Cert Emp Three',
      'Erased Cert Emp',
      secretIssuer,
      secretCertNo,
      secretCertNote,
      'Secret ATLD',
      'Secret PCCC 1',
      secretDiscTitle,
      secretDiscSummary,
      secretHearingRef,
      e1,
      e2,
      e3,
      eErased,
    ]) {
      expect(json).not.toContain(forbidden);
    }

    const taskRow = (
      await adminPool.query<{ title: string; description: string }>(
        `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 AND id = $2`,
        [orgId, res.stagedTaskIds[0]],
      )
    ).rows[0]!;
    expect(taskRow.title).not.toMatch(/\d/);
    expect(taskRow.description).not.toMatch(/\d/);

    if (res.pack.kind === 'certificates_and_discipline_compliance_pack') {
      expect(res.pack.certificates.activeEmployeeCount).toBe(3);
      expect(res.pack.certificates.erasedExcludedCount).toBe(1);
      expect(res.pack.certificates.validSuppressed).toBe(false);
      // 3 completed certs + 1 in_progress training (in_progress must not count as expired/expiring).
      expect(res.pack.certificates.validCount).toBe(4);
      expect(res.pack.certificates.expired.suppressed).toBe(true);
      expect(res.pack.certificates.expired.recordCount).toBeNull();
      expect(res.pack.certificates.expiredMandatory.suppressed).toBe(true);
      expect(res.pack.certificates.expiring30d.suppressed).toBe(true);
      // Complementary suppression: expiring60d (2 emps) minus expiring30d (1 emp) would reveal 1 emp in 31..60d.
      expect(res.pack.certificates.expiring60d.suppressed).toBe(true);
      expect(res.pack.certificates.expiringWithinHorizon.suppressed).toBe(true);
      // e2 owns the sole non-missing-evidence record (in_progress training) -> missingEvidence suppressed.
      expect(res.pack.certificates.missingEvidence.suppressed).toBe(true);
      expect(res.pack.certificates.missingEvidence.recordCount).toBeNull();
      // e1 only has an expired cert -> employeesWithoutValidCert = 1 -> suppressed!
      expect(res.pack.certificates.employeesWithoutValidCert.suppressed).toBe(true);
      // safety_atld & training_course are solo (omitted), fire_pccc stays visible with sub-column complementary suppression.
      expect(res.pack.certificates.suppressedCategoryCount).toBe(2);
      expect(res.pack.certificates.categories.every((c) => c.category !== 'safety_atld')).toBe(true);
      const fireCat = res.pack.certificates.categories.find((c) => c.category === 'fire_pccc');
      expect(fireCat?.suppressed).toBe(true);
      expect(fireCat?.missingEvidenceCount).toBeNull();
      // Codex P1: suppressed top-level expiringWithinHorizon must also null category sub-cells.
      expect(fireCat?.expiringWithinHorizonCount).toBeNull();

      // Discipline: solo active employee -> suppressed & byForm empty (no form name leaked).
      expect(res.pack.discipline.erasedExcludedCount).toBe(1);
      expect(res.pack.discipline.suppressed).toBe(true);
      expect(res.pack.discipline.active.recordCount).toBeNull();
      expect(res.pack.discipline.expungementDueNow.recordCount).toBeNull();
      expect(res.pack.discipline.expungementUpcoming.recordCount).toBeNull();
      expect(res.pack.discipline.byForm).toEqual([]);
      expect(res.pack.discipline.suppressedFormCount).toBe(1);
      expect(res.summaryVi).toContain('ẩn (PDPL)');
    }

    // Org 2 (unsuppressed aggregate test with k >= 2 employees per visible cell).
    const a1 = randomUUID();
    const a2 = randomUUID();
    const a3 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $5, 'Agg Emp 1', 'active', $6),
         ($1, $3, $5, 'Agg Emp 2', 'active', $6),
         ($1, $4, $5, 'Agg Emp 3', 'active', $6)`,
      [org2Id, a1, a2, a3, entity2Id, otherOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_certificate
         (org_id, id, legal_entity_id, employee_id, category, record_kind, is_mandatory, title, issued_on, expires_on, status, created_by)
       VALUES
         ($1, $2, $6, $7, 'ehs_safety', 'certificate', true, 'EHS 1', $9::date, $10::date, 'valid', $12),
         ($1, $3, $6, $8, 'ehs_safety', 'certificate', true, 'EHS 2', $9::date, $11::date, 'valid', $12),
         ($1, $4, $6, $7, 'training_course', 'training', false, 'Optional Course 1', $9::date, NULL, 'valid', $12),
         ($1, $5, $6, $8, 'training_course', 'training', false, 'Optional Course 2', $9::date, NULL, 'valid', $12)`,
      [
        org2Id,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        entity2Id,
        a1,
        a2,
        addDaysIso(todayVn, -200),
        addDaysIso(todayVn, 10),
        addDaysIso(todayVn, 20),
        otherOwner,
      ],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_recognition_discipline
         (org_id, id, legal_entity_id, employee_id, entry_kind, discipline_form, title, issued_on, hearing_held_on, hearing_reference, expunged_after_on, status, recorded_by)
       VALUES
         ($1, $2, $4, $5, 'discipline', 'khien_trach', 'Disc 1', $7::date, $7::date, 'REF-1', NULL, 'active', $8),
         ($1, $3, $4, $6, 'discipline', 'khien_trach', 'Disc 2', $7::date, $7::date, 'REF-2', NULL, 'active', $8)`,
      [
        org2Id,
        randomUUID(),
        randomUUID(),
        entity2Id,
        a1,
        a2,
        addDaysIso(todayVn, -120),
        otherOwner,
      ],
    );

    const res2 = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'certificates_and_discipline_compliance_pack', horizonDays: 30, language: 'en' },
      { actor: asUser(otherOwner), orgId: org2Id, idempotencyKey: `hr-vy-cd-agg-${randomUUID().slice(0, 8)}` },
    );
    if (res2.pack.kind === 'certificates_and_discipline_compliance_pack') {
      expect(res2.pack.certificates.validCount).toBe(4);
      expect(res2.pack.certificates.expiringWithinHorizon.recordCount).toBe(2);
      expect(res2.pack.certificates.expiring30d.recordCount).toBe(2);
      // Optional training courses without file_id are NOT counted as missingEvidence.
      expect(res2.pack.certificates.missingEvidence.recordCount).toBe(2);
      expect(res2.pack.certificates.missingEvidenceMandatory.recordCount).toBe(2);
      // a3 has zero valid certificates (count = 1 -> suppressed!).
      expect(res2.pack.certificates.employeesWithoutValidCert.suppressed).toBe(true);
      expect(res2.pack.certificates.categories).toHaveLength(2);
      expect(res2.pack.certificates.suppressedCategoryCount).toBe(0);

      // Discipline: k = 2 khien_trach overdue via computeDisciplineExpungedAfterOn fallback.
      expect(res2.pack.discipline.suppressed).toBe(false);
      expect(res2.pack.discipline.active.recordCount).toBe(2);
      expect(res2.pack.discipline.expungementDueNow.recordCount).toBe(2);
      expect(res2.pack.discipline.expungementUpcoming.recordCount).toBe(0);
      expect(res2.pack.discipline.missingHearingMetadata.recordCount).toBe(0);
      expect(res2.pack.discipline.byForm).toEqual([
        {
          form: 'khien_trach',
          suppressed: false,
          activeCount: 2,
          expungementDueNowCount: 2,
          expungementUpcomingCount: 0,
        },
      ]);
      expect(res2.pack.discipline.suppressedFormCount).toBe(0);
    }

    // Discipline direct complement-of-one check (Codex P1): in an isolated org, d1 holds
    // 1 missing-hearing record + 1 complete record, and d2 holds 1 missing-hearing record.
    // Both active and missingHearingMetadata have 2 distinct employees, yet the single
    // complete record belongs only to d1 so missingHearingMetadata MUST be suppressed.
    const { orgId: org3Id } = await createOrg(rt, asUser(otherOwner), 'Vy Pack12 Disc Complement Org');
    const entity3Id = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY created_at ASC LIMIT 1`,
        [org3Id],
      )
    ).rows[0]!.id;
    const d1 = randomUUID();
    const d2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $4, 'Disc Comp Emp 1', 'active', $5),
         ($1, $3, $4, 'Disc Comp Emp 2', 'active', $5)`,
      [org3Id, d1, d2, entity3Id, otherOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_recognition_discipline
         (org_id, id, legal_entity_id, employee_id, entry_kind, discipline_form, title, issued_on, hearing_held_on, hearing_reference, expunged_after_on, status, recorded_by)
       VALUES
         ($1, $2, $5, $6, 'discipline', 'khien_trach', 'Disc Missing 1', $8::date, NULL, NULL, NULL, 'active', $9),
         ($1, $3, $5, $7, 'discipline', 'khien_trach', 'Disc Missing 2', $8::date, NULL, NULL, NULL, 'active', $9),
         ($1, $4, $5, $6, 'discipline', 'khien_trach', 'Disc Complete Only d1', $8::date, $8::date, 'REF-D1-ONLY', NULL, 'active', $9)`,
      [
        org3Id,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        entity3Id,
        d1,
        d2,
        addDaysIso(todayVn, -120),
        otherOwner,
      ],
    );
    const res3Comp = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'certificates_and_discipline_compliance_pack', horizonDays: 30, language: 'en' },
      { actor: asUser(otherOwner), orgId: org3Id, idempotencyKey: `hr-vy-cd-dcomp-${randomUUID().slice(0, 8)}` },
    );
    if (res3Comp.pack.kind === 'certificates_and_discipline_compliance_pack') {
      expect(res3Comp.pack.discipline.suppressed).toBe(false);
      expect(res3Comp.pack.discipline.active.employeeCount).toBe(2);
      expect(res3Comp.pack.discipline.missingHearingMetadata.suppressed).toBe(true);
      expect(res3Comp.pack.discipline.missingHearingMetadata.recordCount).toBeNull();
    }

    // Per-form complement-of-one check (Codex P1): multiple forms both have not-due records
    // globally (so global dueNow stays visible), while khien_trach's not-due complement belongs
    // solely to d1 -> khien_trach.expungementDueNowCount must be suppressed.
    const { orgId: org4Id } = await createOrg(rt, asUser(otherOwner), 'Vy Pack12 Form Comp Org');
    const entity4Id = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY created_at ASC LIMIT 1`,
        [org4Id],
      )
    ).rows[0]!.id;
    const f1 = randomUUID();
    const f2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $4, 'Form Comp Emp 1', 'active', $5),
         ($1, $3, $4, 'Form Comp Emp 2', 'active', $5)`,
      [org4Id, f1, f2, entity4Id, otherOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_recognition_discipline
         (org_id, id, legal_entity_id, employee_id, entry_kind, discipline_form, title, issued_on, hearing_held_on, hearing_reference, expunged_after_on, status, recorded_by)
       VALUES
         ($1, $2, $8, $9, 'discipline', 'khien_trach', 'KT Due 1', $11::date, $11::date, 'R1', NULL, 'active', $14),
         ($1, $3, $8, $10, 'discipline', 'khien_trach', 'KT Due 2', $11::date, $11::date, 'R2', NULL, 'active', $14),
         ($1, $4, $8, $9, 'discipline', 'khien_trach', 'KT Not Due Only f1', $13::date, $13::date, 'R3', NULL, 'active', $14),
         ($1, $5, $8, $9, 'discipline', 'keo_dai_nang_luong', 'KDNL Due 1', $12::date, $12::date, 'R4', NULL, 'active', $14),
         ($1, $6, $8, $10, 'discipline', 'keo_dai_nang_luong', 'KDNL Due 2', $12::date, $12::date, 'R5', NULL, 'active', $14),
         ($1, $7, $8, $10, 'discipline', 'keo_dai_nang_luong', 'KDNL Not Due f2', $13::date, $13::date, 'R6', NULL, 'active', $14)`,
      [
        org4Id,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        entity4Id,
        f1,
        f2,
        addDaysIso(todayVn, -120),
        addDaysIso(todayVn, -210),
        addDaysIso(todayVn, -10),
        otherOwner,
      ],
    );
    const res4Form = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'certificates_and_discipline_compliance_pack', horizonDays: 30, language: 'en' },
      { actor: asUser(otherOwner), orgId: org4Id, idempotencyKey: `hr-vy-cd-fcomp-${randomUUID().slice(0, 8)}` },
    );
    if (res4Form.pack.kind === 'certificates_and_discipline_compliance_pack') {
      expect(res4Form.pack.discipline.suppressed).toBe(false);
      expect(res4Form.pack.discipline.expungementDueNow.suppressed).toBe(false);
      expect(
        res4Form.pack.discipline.byForm.every((f) => f.expungementDueNowCount === null),
      ).toBe(true);
    }

    // Holistic certificate binary complement & discipline union complement checks (Codex P1):
    // - Org 5A: c1 and c2 both have expired certs in safety_atld; c1 also has 1 non-expired cert
    //   (validCount=3, expiredCount=2 -> reveals 1 non-expired cert held solely by c1 -> expired suppressed!).
    // - Org 5B: c1 and c2 each have 1 dueNow + 1 upcoming record; c1 also has 1 record outside both
    //   windows (active=5, dueNow=2, upcoming=2 -> reveals 1 residual record held solely by c1 -> upcoming suppressed!).
    const { orgId: org5Id } = await createOrg(rt, asUser(otherOwner), 'Vy Pack12 Disjoint Partitions Org');
    const entity5Id = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY created_at ASC LIMIT 1`,
        [org5Id],
      )
    ).rows[0]!.id;
    const c1 = randomUUID();
    const c2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $4, 'Part Emp 1', 'active', $5),
         ($1, $3, $4, 'Part Emp 2', 'active', $5)`,
      [org5Id, c1, c2, entity5Id, otherOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_certificate
         (org_id, id, legal_entity_id, employee_id, category, record_kind, completion_status, is_mandatory, title, issued_on, expires_on, status, created_by)
       VALUES
         ($1, $2, $5, $6, 'safety_atld', 'certificate', 'completed', true, 'Exp 1', $8::date, $9::date, 'valid', $11),
         ($1, $3, $5, $7, 'safety_atld', 'certificate', 'completed', true, 'Exp 2', $8::date, $9::date, 'valid', $11),
         ($1, $4, $5, $6, 'safety_atld', 'certificate', 'completed', true, 'Still Valid c1', $8::date, $10::date, 'valid', $11)`,
      [
        org5Id,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        entity5Id,
        c1,
        c2,
        addDaysIso(todayVn, -400),
        addDaysIso(todayVn, -5),
        addDaysIso(todayVn, 120),
        otherOwner,
      ],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_recognition_discipline
         (org_id, id, legal_entity_id, employee_id, entry_kind, discipline_form, title, issued_on, hearing_held_on, hearing_reference, expunged_after_on, status, recorded_by)
       VALUES
         ($1, $2, $7, $8, 'discipline', 'khien_trach', 'Due 1', $10::date, $10::date, 'H1', $11::date, 'active', $14),
         ($1, $3, $7, $9, 'discipline', 'khien_trach', 'Due 2', $10::date, $10::date, 'H2', $11::date, 'active', $14),
         ($1, $4, $7, $8, 'discipline', 'khien_trach', 'Up 1', $10::date, $10::date, 'H3', $12::date, 'active', $14),
         ($1, $5, $7, $9, 'discipline', 'khien_trach', 'Up 2', $10::date, $10::date, 'H4', $12::date, 'active', $14),
         ($1, $6, $7, $8, 'discipline', 'khien_trach', 'Neither c1', $10::date, $10::date, 'H5', $13::date, 'active', $14)`,
      [
        org5Id,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        entity5Id,
        c1,
        c2,
        addDaysIso(todayVn, -120),
        addDaysIso(todayVn, -1),
        addDaysIso(todayVn, 15),
        addDaysIso(todayVn, 90),
        otherOwner,
      ],
    );
    const res5Part = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'certificates_and_discipline_compliance_pack', horizonDays: 30, language: 'en' },
      { actor: asUser(otherOwner), orgId: org5Id, idempotencyKey: `hr-vy-cd-part-${randomUUID().slice(0, 8)}` },
    );
    if (res5Part.pack.kind === 'certificates_and_discipline_compliance_pack') {
      // Certificate binary complement: validCount=3, expiredCount=2 -> non-expired belongs solely to c1.
      expect(res5Part.pack.certificates.validCount).toBe(3);
      expect(res5Part.pack.certificates.expired.suppressed).toBe(true);
      expect(res5Part.pack.certificates.expired.recordCount).toBeNull();
      expect(
        res5Part.pack.certificates.categories.every((c) => c.expiredCount === null),
      ).toBe(true);
      // Mandatory complement against validCount (valid=3, expiredMandatory=2 -> residual belongs solely to c1).
      expect(res5Part.pack.certificates.expiredMandatory.suppressed).toBe(true);
      expect(res5Part.pack.certificates.expiredMandatory.recordCount).toBeNull();
      // Discipline union complement: active=5, dueNow=2, upcoming=2 -> residual belongs solely to c1.
      expect(res5Part.pack.discipline.active.recordCount).toBe(5);
      expect(res5Part.pack.discipline.expungementDueNow.suppressed).toBe(false);
      expect(res5Part.pack.discipline.expungementUpcoming.suppressed).toBe(true);
      expect(res5Part.pack.discipline.expungementUpcoming.recordCount).toBeNull();
      expect(
        res5Part.pack.discipline.byForm.every((f) => f.expungementUpcomingCount === null),
      ).toBe(true);
    }

    // Fixed-window binary complement check (Codex P1): horizonDays=30, w1 and w2 both expire in 15d,
    // w1 also holds 1 expired cert -> valid=3, expiring30d/expiring60d/expiringWithinHorizon all suppressed
    // and synchronized across equal-window fields and category sub-columns.
    const { orgId: org6Id } = await createOrg(rt, asUser(otherOwner), 'Vy Pack12 Fixed Window Comp Org');
    const entity6Id = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY created_at ASC LIMIT 1`,
        [org6Id],
      )
    ).rows[0]!.id;
    const w1 = randomUUID();
    const w2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $4, 'Win Emp 1', 'active', $5),
         ($1, $3, $4, 'Win Emp 2', 'active', $5)`,
      [org6Id, w1, w2, entity6Id, otherOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_certificate
         (org_id, id, legal_entity_id, employee_id, category, record_kind, completion_status, is_mandatory, title, issued_on, expires_on, status, created_by)
       VALUES
         ($1, $2, $5, $6, 'fire_pccc', 'certificate', 'completed', true, 'Soon 1', $8::date, $9::date, 'valid', $11),
         ($1, $3, $5, $7, 'fire_pccc', 'certificate', 'completed', true, 'Soon 2', $8::date, $9::date, 'valid', $11),
         ($1, $4, $5, $6, 'fire_pccc', 'certificate', 'completed', true, 'Expired w1', $8::date, $10::date, 'valid', $11)`,
      [
        org6Id,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        entity6Id,
        w1,
        w2,
        addDaysIso(todayVn, -400),
        addDaysIso(todayVn, 15),
        addDaysIso(todayVn, -5),
        otherOwner,
      ],
    );
    const res6Win = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'certificates_and_discipline_compliance_pack', horizonDays: 30, language: 'en' },
      { actor: asUser(otherOwner), orgId: org6Id, idempotencyKey: `hr-vy-cd-win-${randomUUID().slice(0, 8)}` },
    );
    if (res6Win.pack.kind === 'certificates_and_discipline_compliance_pack') {
      expect(res6Win.pack.certificates.validCount).toBe(3);
      expect(res6Win.pack.certificates.expired.suppressed).toBe(true);
      expect(res6Win.pack.certificates.expiringWithinHorizon.suppressed).toBe(true);
      expect(res6Win.pack.certificates.expiring30d.suppressed).toBe(true);
      expect(res6Win.pack.certificates.expiring60d.suppressed).toBe(true);
      expect(
        res6Win.pack.certificates.categories.every((c) => c.expiringWithinHorizonCount === null),
      ).toBe(true);
    }

    // Hidden-employee union check across multiple suppressed categories/forms (Codex P1):
    // u1 is the sole owner of 2 solo categories (safety_atld, food_hygiene) and 2 solo forms
    // (khien_trach, cach_chuc) alongside visible 2-employee partners (fire_pccc, keo_dai_nang_luong).
    // Both partner rows must be suppressed so validCount/active minus sum(visible) cannot isolate u1.
    const extraOwner = await upsertIdentity(db, {
      issuer: 'hr-vy-cd',
      subject: `extra-${randomUUID()}`,
      email: `extra-${randomUUID().slice(0, 8)}@hr-vy.test`,
      name: null,
    });
    const { orgId: org7Id } = await createOrg(rt, asUser(extraOwner), 'Vy Pack12 Union Hide Org');
    const entity7Id = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY created_at ASC LIMIT 1`,
        [org7Id],
      )
    ).rows[0]!.id;
    const u1 = randomUUID();
    const u2 = randomUUID();
    const u3 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $5, 'Union Emp 1', 'active', $6),
         ($1, $3, $5, 'Union Emp 2', 'active', $6),
         ($1, $4, $5, 'Union Emp 3', 'active', $6)`,
      [org7Id, u1, u2, u3, entity7Id, extraOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_certificate
         (org_id, id, legal_entity_id, employee_id, category, record_kind, completion_status, is_mandatory, title, issued_on, expires_on, status, created_by)
       VALUES
         ($1, $2, $6, $7, 'safety_atld', 'certificate', 'completed', true, 'Solo ATLD u1', $10::date, NULL, 'valid', $11),
         ($1, $3, $6, $7, 'food_hygiene', 'certificate', 'completed', true, 'Solo Food u1', $10::date, NULL, 'valid', $11),
         ($1, $4, $6, $8, 'fire_pccc', 'certificate', 'completed', true, 'Partner PCCC u2', $10::date, NULL, 'valid', $11),
         ($1, $5, $6, $9, 'fire_pccc', 'certificate', 'completed', true, 'Partner PCCC u3', $10::date, NULL, 'valid', $11)`,
      [
        org7Id,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        entity7Id,
        u1,
        u2,
        u3,
        addDaysIso(todayVn, -100),
        extraOwner,
      ],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_recognition_discipline
         (org_id, id, legal_entity_id, employee_id, entry_kind, discipline_form, title, issued_on, hearing_held_on, hearing_reference, expunged_after_on, status, recorded_by)
       VALUES
         ($1, $2, $6, $7, 'discipline', 'khien_trach', 'Solo KT u1', $10::date, $10::date, 'U1', NULL, 'active', $11),
         ($1, $3, $6, $7, 'discipline', 'cach_chuc', 'Solo CC u1', $10::date, $10::date, 'U2', NULL, 'active', $11),
         ($1, $4, $6, $8, 'discipline', 'keo_dai_nang_luong', 'Partner KDNL u2', $10::date, $10::date, 'U3', NULL, 'active', $11),
         ($1, $5, $6, $9, 'discipline', 'keo_dai_nang_luong', 'Partner KDNL u3', $10::date, $10::date, 'U4', NULL, 'active', $11)`,
      [
        org7Id,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        entity7Id,
        u1,
        u2,
        u3,
        addDaysIso(todayVn, -120),
        extraOwner,
      ],
    );
    const res7Union = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'certificates_and_discipline_compliance_pack', horizonDays: 30, language: 'en' },
      { actor: asUser(extraOwner), orgId: org7Id, idempotencyKey: `hr-vy-cd-union-${randomUUID().slice(0, 8)}` },
    );
    if (res7Union.pack.kind === 'certificates_and_discipline_compliance_pack') {
      expect(res7Union.pack.certificates.categories).toEqual([]);
      expect(res7Union.pack.certificates.suppressedCategoryCount).toBe(3);
      expect(res7Union.pack.discipline.byForm).toEqual([]);
      expect(res7Union.pack.discipline.suppressedFormCount).toBe(3);
    }

    // Window employeeCount difference check (Codex P1 PRRT_kwDOT_fCws7LSW1f):
    // A and B expire in 30d (employeeCount=2); A and C expire in 31-60d (deltaEmployees={A,C}, size=2,
    // yet 60d employeeCount=3 -> 3 - 2 = 1 reveals solo new employee C -> expiring60d MUST be suppressed).
    const { orgId: org8Id } = await createOrg(rt, asUser(extraOwner), 'Vy Pack12 EmpCount Diff Org');
    const entity8Id = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY created_at ASC LIMIT 1`,
        [org8Id],
      )
    ).rows[0]!.id;
    const edA = randomUUID();
    const edB = randomUUID();
    const edC = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES
         ($1, $2, $5, 'EmpDiff A', 'active', $6),
         ($1, $3, $5, 'EmpDiff B', 'active', $6),
         ($1, $4, $5, 'EmpDiff C', 'active', $6)`,
      [org8Id, edA, edB, edC, entity8Id, extraOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_certificate
         (org_id, id, legal_entity_id, employee_id, category, record_kind, completion_status, is_mandatory, title, issued_on, expires_on, status, created_by)
       VALUES
         ($1, $2, $6, $7, 'fire_pccc', 'certificate', 'completed', true, '30d A', $10::date, $11::date, 'valid', $13),
         ($1, $3, $6, $8, 'fire_pccc', 'certificate', 'completed', true, '30d B', $10::date, $11::date, 'valid', $13),
         ($1, $4, $6, $7, 'fire_pccc', 'certificate', 'completed', true, '45d A', $10::date, $12::date, 'valid', $13),
         ($1, $5, $6, $9, 'fire_pccc', 'certificate', 'completed', true, '45d C', $10::date, $12::date, 'valid', $13)`,
      [
        org8Id,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        entity8Id,
        edA,
        edB,
        edC,
        addDaysIso(todayVn, -200),
        addDaysIso(todayVn, 15),
        addDaysIso(todayVn, 45),
        extraOwner,
      ],
    );
    const res8EmpDiff = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'certificates_and_discipline_compliance_pack', horizonDays: 60, language: 'en' },
      { actor: asUser(extraOwner), orgId: org8Id, idempotencyKey: `hr-vy-cd-ediff-${randomUUID().slice(0, 8)}` },
    );
    if (res8EmpDiff.pack.kind === 'certificates_and_discipline_compliance_pack') {
      expect(res8EmpDiff.pack.certificates.expiring30d.suppressed).toBe(false);
      expect(res8EmpDiff.pack.certificates.expiring30d.employeeCount).toBe(2);
      expect(res8EmpDiff.pack.certificates.expiring60d.suppressed).toBe(true);
      expect(res8EmpDiff.pack.certificates.expiringWithinHorizon.suppressed).toBe(true);
    }

    // Multi-cert delta contributor check (Codex P1): both a1 and a2 already expire in 30d;
    // adding one extra cert for a1 only at +45d must suppress expiring60d and expiringWithinHorizon(60).
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_certificate
         (org_id, id, legal_entity_id, employee_id, category, record_kind, completion_status, is_mandatory, title, issued_on, expires_on, status, created_by)
       VALUES ($1, $2, $3, $4, 'ehs_safety', 'certificate', 'completed', true, 'EHS Extra 45d', $5::date, $6::date, 'valid', $7)`,
      [
        org2Id,
        randomUUID(),
        entity2Id,
        a1,
        addDaysIso(todayVn, -200),
        addDaysIso(todayVn, 45),
        otherOwner,
      ],
    );
    const res2Delta = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'certificates_and_discipline_compliance_pack', horizonDays: 60, language: 'en' },
      { actor: asUser(otherOwner), orgId: org2Id, idempotencyKey: `hr-vy-cd-delta-${randomUUID().slice(0, 8)}` },
    );
    if (res2Delta.pack.kind === 'certificates_and_discipline_compliance_pack') {
      expect(res2Delta.pack.certificates.expiring30d.suppressed).toBe(false);
      expect(res2Delta.pack.certificates.expiring60d.suppressed).toBe(true);
      expect(res2Delta.pack.certificates.expiringWithinHorizon.suppressed).toBe(true);
      expect(
        res2Delta.pack.certificates.categories.every((c) => c.expiringWithinHorizonCount === null),
      ).toBe(true);
    }

    // Non-mandatory complement contributor check (Codex P1): both a1 and a2 already hold mandatory
    // certs missing evidence; adding one non-mandatory certificate for a1 only must suppress
    // missingEvidenceMandatory even though distinct employee counts match.
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_certificate
         (org_id, id, legal_entity_id, employee_id, category, record_kind, completion_status, is_mandatory, title, issued_on, expires_on, status, created_by)
       VALUES ($1, $2, $3, $4, 'ehs_safety', 'certificate', 'completed', false, 'Optional Cert Missing File', $5::date, NULL, 'valid', $6)`,
      [
        org2Id,
        randomUUID(),
        entity2Id,
        a1,
        addDaysIso(todayVn, -100),
        otherOwner,
      ],
    );
    const res2NonMand = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'certificates_and_discipline_compliance_pack', horizonDays: 30, language: 'en' },
      { actor: asUser(otherOwner), orgId: org2Id, idempotencyKey: `hr-vy-cd-nm-${randomUUID().slice(0, 8)}` },
    );
    if (res2NonMand.pack.kind === 'certificates_and_discipline_compliance_pack') {
      expect(res2NonMand.pack.certificates.missingEvidence.suppressed).toBe(false);
      expect(res2NonMand.pack.certificates.missingEvidenceMandatory.suppressed).toBe(true);
      expect(res2NonMand.pack.certificates.missingEvidenceMandatory.recordCount).toBeNull();
    }

    // RBAC: member 403, MCP 403, cross-org legal entity 404.
    await expect(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'certificates_and_discipline_compliance_pack', horizonDays: 30 },
        { actor: asUser(member), orgId, idempotencyKey: `hr-vy-cd-mem-${randomUUID().slice(0, 8)}` },
      ),
    ).rejects.toMatchObject({ status: 403 });

    const companyGrantId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
       VALUES ($1, $2, $3, $4, 'Vy MCP', 'client.example.com', ARRAY['ludy.read'], $5, now(), now() + interval '30 days', $3, 'company')`,
      [orgId, companyGrantId, owner, `client-${companyGrantId}`, `oauth-${companyGrantId}`],
    );
    await expect(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'certificates_and_discipline_compliance_pack', horizonDays: 30 },
        {
          actor: {
            ...asUser(owner),
            mcp: {
              grantId: companyGrantId,
              clientId: `client-${companyGrantId}`,
              clientName: 'Vy MCP',
              scopes: ['ludy.read'],
              kind: 'company' as const,
            },
          },
          orgId,
          idempotencyKey: `hr-vy-cd-mcp-${randomUUID().slice(0, 8)}`,
        },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    await expect(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'certificates_and_discipline_compliance_pack', legalEntityId: entity2Id, horizonDays: 30 },
        { actor: asUser(owner), orgId, idempotencyKey: `hr-vy-cd-xorg-${randomUUID().slice(0, 8)}` },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // Fixed horizonDays buckets (30 | 60 | 90) enforced for Pack #12 (#14443).
    for (const invalidHorizon of [31, 32, 45]) {
      await expect(
        rt.execute(
          HR_VY_OPS_DISPATCH_COMMAND,
          { kind: 'certificates_and_discipline_compliance_pack', horizonDays: invalidHorizon },
          { actor: asUser(owner), orgId, idempotencyKey: `hr-vy-cd-bad-h-${invalidHorizon}-${randomUUID().slice(0, 6)}` },
        ),
      ).rejects.toMatchObject({ status: 422, code: 'VALIDATION' });
    }
    const res90 = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'certificates_and_discipline_compliance_pack', horizonDays: 90, language: 'en' },
      { actor: asUser(owner), orgId, idempotencyKey: `hr-vy-cd-90-${randomUUID().slice(0, 8)}` },
    );
    expect(res90.pack.kind).toBe('certificates_and_discipline_compliance_pack');
    if (res90.pack.kind === 'certificates_and_discipline_compliance_pack') {
      expect(res90.pack.horizonDays).toBe(90);
    }
  });
});
