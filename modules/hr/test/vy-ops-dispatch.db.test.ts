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
  type HrVyOpsDispatchResult,
  type HrVyOpsReadinessResult,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey } from '@ludy/kernel-runtime';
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
});
