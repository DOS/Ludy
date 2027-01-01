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
    expect(readiness.supportedPacks).toHaveLength(8);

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
});
