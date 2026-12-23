// SPDX-License-Identifier: AGPL-3.0-only
// Stage 14A (S14-1, #6971): Weekly HR Unified Action Feed (`hr.action_feed`) integration tests on PostgreSQL 17:
// - owner/admin unified action center across all 12 SME HR weekly obligations & urgency buckets
//   (`overdue`, `within_7d`, `days_8_15`, `days_16_30`, `attention`), 0 VND AI (`llmCost === 0`);
// - legalEntityId filter isolation & ctx_le_scope() restriction;
// - active L1 department manager (`member`) strictly scoped to managed dept(s) pending_l1 & direct-report probation/contract deadlines linking to /hr/my;
// - non-manager member & viewer receive empty items/counts/brief;
// - zero PII in returned payloads, zero DB/audit writes, cross-org isolation, MODULE_OFF gating.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zHrActionFeedResult,
  type HrActionFeedResult,
  type HrAppraisalCycleView,
  type HrAssetWriteResult,
  type HrCertificateWriteResult,
  type HrEmployeeDocumentWriteResult,
  type HrLeaveCarryoverCommitResult,
  type HrPitFinalizationListResult,
  type HrPitFinalizationSyncResult,
  type HrRunWritten,
  type HrSelfLeaveSubmitResult,
  type HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  mintContextToken,
  parseVaultKey,
} from '@ludy/kernel-runtime';
import { hrActionFeed, hrCommands, hrManifest, hrQueries } from '../src/index.ts';

const contextToken = (userId: string, orgId: string) =>
  mintContextToken(process.env.LUDY_CONTEXT_TOKEN_KEY ?? '', {
    userId,
    orgId,
    sessionId: null,
    aal: 'aal1',
    mfaAt: null,
  });

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('HR Weekly Unified Action Feed (#6971, Stage 14A)', () => {
  const dbName = `ludy_test_hr_action_feed_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle;
  let appPool: PoolHandle;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function setupOrg(namePrefix = 'Cty Action Feed') {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string) =>
      upsertIdentity(db, {
        issuer: 'hr-action-feed',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr-action-feed.test`,
        name: null,
      });
    const owner = await person('owner');
    const admin = await person('admin');
    const mgrEng = await person('mgr-eng');
    const mgrSales = await person('mgr-sales');
    const staffEng = await person('staff-eng');
    const staffSales = await person('staff-sales');
    const nonMgr = await person('nonmgr');
    const viewer = await person('viewer');

    const created = await createOrg(rt, asUser(owner), `${namePrefix} ${tag}`);
    const orgId = created.orgId;
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'member'),
              ($1, $5, 'member'),
              ($1, $6, 'member'),
              ($1, $7, 'member'),
              ($1, $8, 'viewer')`,
      [orgId, admin, mgrEng, mgrSales, staffEng, staffSales, nonMgr, viewer],
    );

    const defaultEntityRow = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY created_at, id LIMIT 1`,
      [orgId],
    );
    const defaultEntityId = defaultEntityRow.rows[0]?.id as string;

    const branch = async (name = 'Chi nhánh HN') => {
      const res = await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, $2, 'branch', $3) RETURNING id`,
        [orgId, name, owner],
      );
      return res.rows[0]?.id as string;
    };

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown,
      actor: Parameters<Runtime['execute']>[2]['actor'] = asUser(userId),
    ) => rt.execute<O>(name, input, { actor, orgId });
    const query = <O>(
      userId: string,
      name: string,
      input: unknown = {},
      actor: Parameters<Runtime['query']>[2]['actor'] = asUser(userId),
    ) => rt.query<O>(name, input, { actor, orgId });

    return {
      orgId,
      defaultEntityId,
      owner,
      admin,
      mgrEng,
      mgrSales,
      staffEng,
      staffSales,
      nonMgr,
      viewer,
      branch,
      exec,
      query,
    };
  }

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

  it('covers all 12 HR weekly obligations, urgency buckets, legalEntityId isolation, L1 scoping, zero PII, and MODULE_OFF', async () => {
    const o = await setupOrg('Cty SME Tuần');
    const otherOrg = await setupOrg('Cty Khác');
    const branchId = await o.branch('Chi nhánh Đà Nẵng');

    // Reference date: 2026-11-22 ICT (inside annual 01/PLI window due 2026-12-05 -> 13d -> days_8_15)
    const asOf = '2026-11-22T10:00:00+07:00';

    // Departments: Engineering (managed by mgrEng) and Sales (managed by mgrSales)
    const deptEngRes = await o.exec<{ departmentId: string }>(o.owner, 'hr.department.add', {
      legalEntityId: o.defaultEntityId,
      code: 'ENG',
      name: 'Kỹ thuật',
    });
    const deptEng = deptEngRes.departmentId;
    await o.exec(o.owner, 'hr.department.set_manager', { departmentId: deptEng, managerUserId: o.mgrEng });
    await o.exec(
      o.owner,
      'kernel.member.role.assign',
      {
        userId: o.mgrEng,
        roleKey: 'external_accountant',
        legalEntityId: o.defaultEntityId,
      },
      asMfa(o.owner),
    );

    const deptSalesRes = await o.exec<{ departmentId: string }>(o.owner, 'hr.department.add', {
      legalEntityId: o.defaultEntityId,
      code: 'SALES',
      name: 'Kinh doanh',
    });
    const deptSales = deptSalesRes.departmentId;
    await o.exec(o.owner, 'hr.department.set_manager', { departmentId: deptSales, managerUserId: o.mgrSales });

    // 1. Probation within_7d (2026-11-26 = 4d) in deptEng + overdue probation (2026-11-18 = -4d) in deptSales
    const engProbEmp = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Canary Eng Probation',
      departmentId: deptEng,
      employment: {
        effectiveFrom: '2026-10-01',
        contractType: 'fixed_term',
        contractForm: 'written',
        termMonths: 12,
        contractEndOn: '2027-09-30',
        fixedTermSequence: 1,
        probationRoleTier: 'college_or_above',
        probationEndOn: '2026-11-26',
        region: 'I',
        baseWage: '21000000',
        probationWage: '18000000',
      },
    });
    await o.exec(o.owner, 'hr.payroll.employee.link_member', {
      employeeId: engProbEmp.employeeId,
      userId: o.staffEng,
    });

    const salesOverdueProbEmp = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Canary Sales Overdue Prob',
      departmentId: deptSales,
      employment: {
        effectiveFrom: '2026-09-25',
        contractType: 'fixed_term',
        contractForm: 'written',
        termMonths: 12,
        contractEndOn: '2027-09-24',
        fixedTermSequence: 1,
        probationRoleTier: 'college_or_above',
        probationEndOn: '2026-11-18',
        region: 'I',
        baseWage: '19000000',
        probationWage: '16500000',
      },
    });
    await o.exec(o.owner, 'hr.payroll.employee.link_member', {
      employeeId: salesOverdueProbEmp.employeeId,
      userId: o.staffSales,
    });

    // 2. Contract renewal: 22d (2026-12-14 -> days_16_30) in deptEng + expired (2026-11-10 -> overdue) in branch
    await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Canary Eng Contract 22d',
      departmentId: deptEng,
      employment: {
        effectiveFrom: '2025-12-15',
        contractType: 'fixed_term',
        contractForm: 'written',
        termMonths: 12,
        contractEndOn: '2026-12-14',
        fixedTermSequence: 1,
        region: 'I',
        baseWage: '22000000',
      },
    });
    const branchContractEmp = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Canary Branch Contract Expired',
      legalEntityId: branchId,
      employment: {
        effectiveFrom: '2025-11-11',
        contractType: 'fixed_term',
        contractForm: 'written',
        termMonths: 12,
        contractEndOn: '2026-11-10',
        fixedTermSequence: 1,
        region: 'I',
        baseWage: '25000000',
      },
    });

    // 3. Foreign work permit expiring in 10d (2026-12-02 -> days_8_15)
    await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Canary Foreign Expert',
      isForeign: true,
      workPermitExempt: false,
      workPermitNumber: 'WP-FEED-01',
      workPermitExpiresOn: '2026-12-02',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '45000000',
      },
    });

    // 4. Certificate expiring in 5d (2026-11-27 -> within_7d)
    await o.exec<HrCertificateWriteResult>(o.admin, 'hr.certificates.create', {
      employeeId: engProbEmp.employeeId,
      category: 'safety_atld',
      title: 'Chứng chỉ ATLĐ nhóm 3',
      issuedOn: '2025-11-27',
      expiresOn: '2026-11-27',
      renewalReminderDays: 30,
    });

    // 5. Mandatory onboarding doc vault adopted in defaultEntityId (1 doc uploaded -> others missing mandatory docs)
    await o.exec<HrEmployeeDocumentWriteResult>(o.admin, 'hr.employee_document.upsert', {
      employeeId: engProbEmp.employeeId,
      documentKind: 'cccd_id',
      title: 'CCCD Canary',
      issuedOn: '2024-01-01',
    });

    // 6. Unreturned offboarding asset (ended employee holding assigned asset)
    const offboardingEmp = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Canary Offboarding Asset Holder',
      employment: {
        effectiveFrom: '2025-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '15000000',
      },
    });
    await o.exec<HrAssetWriteResult>(o.admin, 'hr.assets.assign', {
      employeeId: offboardingEmp.employeeId,
      assetCode: 'TS-FEED-01',
      assetName: 'Laptop Công Ty',
      handedOverOn: '2025-02-01',
    });
    await o.exec(o.owner, 'hr.payroll.employee.end', {
      employeeId: offboardingEmp.employeeId,
      endedOn: '2026-11-15',
      assetOverrideNote: 'Giữ laptop chờ bàn giao',
    });

    // 7. Pending approvals: 1 pending_l1 in Engineering + 1 pending_l1 in Sales
    await o.exec<HrSelfLeaveSubmitResult>(o.staffEng, 'hr.self.leave.request_submit', {
      startOn: '2026-12-01',
      endOn: '2026-12-01',
      kind: 'unpaid_leave',
      days: '1',
      reason: 'Lý do bí mật Eng',
    });
    await o.exec<HrSelfLeaveSubmitResult>(o.staffSales, 'hr.self.leave.request_submit', {
      startOn: '2026-12-02',
      endOn: '2026-12-02',
      kind: 'unpaid_leave',
      days: '1',
      reason: 'Lý do bí mật Sales',
    });

    // 8. Unlocked draft payroll run
    await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
      month: '2026-11',
      legalEntityId: o.defaultEntityId,
    });

    // 9. Open appraisal cycle (managerDueOn = 2026-12-10 -> 18d -> days_16_30)
    await o.exec<HrAppraisalCycleView>(o.owner, 'hr.appraisal.cycle.create', {
      legalEntityId: o.defaultEntityId,
      title: 'Đánh giá Q4 2026',
      periodLabel: '2026-Q4',
      startsOn: '2026-11-01',
      endsOn: '2026-12-15',
      selfDueOn: '2026-12-01',
      managerDueOn: '2026-12-10',
      openImmediately: true,
    });

    // 10. Pending PIT 08/UQ-QTT-TNCN forms (2026 tax year -> due 2027-03-31 -> attention)
    await o.exec<HrPitFinalizationSyncResult>(o.owner, 'hr.declarations.pit_finalization.sync', {
      legalEntityId: o.defaultEntityId,
      taxYear: 2026,
    });
    const pitList = await o.query<HrPitFinalizationListResult>(o.owner, 'hr.declarations.pit_finalization.list', {
      legalEntityId: o.defaultEntityId,
      taxYear: 2026,
    });
    expect(pitList.items.length).toBeGreaterThanOrEqual(1);
    await o.exec(o.owner, 'hr.declarations.pit_finalization.update', {
      itemId: pitList.items[0]!.id,
      eligibilityStatus: 'eligible',
      authorizationStatus: 'pending_employee',
    });

    // 11. Q1 leave carryover expiry (preview + commit 2026 -> 2027, expires 2027-03-31; tested on 2027-03-20 below)
    await o.exec(o.admin, 'hr.payroll.leave.carryover.preview', {
      fromYear: 2026,
      toYear: 2027,
      legalEntityId: o.defaultEntityId,
    });
    await o.exec<HrLeaveCarryoverCommitResult>(o.admin, 'hr.payroll.leave.carryover.commit', {
      fromYear: 2026,
      toYear: 2027,
      legalEntityId: o.defaultEntityId,
    });

    const countAuditAndWrites = async () => {
      const res = await adminPool.query<{ c: string }>(`SELECT count(*)::text AS c FROM ludy_kernel.audit_event WHERE org_id = $1`, [
        o.orgId,
      ]);
      return Number(res.rows[0]?.c ?? 0);
    };
    const auditBefore = await countAuditAndWrites();

    // Owner & admin see identical org-wide action feed across buckets & categories
    const ownerFeed = await o.query<HrActionFeedResult>(o.owner, 'hr.action_feed', { now: asOf });
    const adminFeed = await o.query<HrActionFeedResult>(o.admin, 'hr.action_feed', { now: asOf });
    expect(zHrActionFeedResult.parse(ownerFeed)).toEqual(ownerFeed);
    expect(ownerFeed.llmCost).toBe(0);
    expect(ownerFeed.callerRole).toBe('owner');
    expect(adminFeed.callerRole).toBe('admin');
    expect(ownerFeed.items).toEqual(adminFeed.items);
    expect(ownerFeed.bucketCounts).toEqual(adminFeed.bucketCounts);

    const byId = new Map(ownerFeed.items.map((item) => [item.id, item]));
    expect(byId.get('probation-overdue')).toMatchObject({
      category: 'probation',
      bucket: 'overdue',
      count: 1,
      dueDate: '2026-11-18',
      daysRemaining: -4,
      href: '/hr/employees?focus=probation',
      severity: 'critical',
    });
    expect(byId.get('probation-upcoming')).toMatchObject({
      category: 'probation',
      bucket: 'within_7d',
      count: 1,
      dueDate: '2026-11-26',
      daysRemaining: 4,
      href: '/hr/employees?focus=probation',
      severity: 'warn',
    });
    expect(byId.get('contract-renewal-overdue')).toMatchObject({
      category: 'contract_renewal',
      bucket: 'overdue',
      count: 1,
      dueDate: '2026-11-10',
      daysRemaining: -12,
      href: '/hr/employees?focus=expiring',
      severity: 'critical',
    });
    expect(byId.get('contract-renewal-upcoming')).toMatchObject({
      category: 'contract_renewal',
      bucket: 'days_16_30',
      count: 1,
      dueDate: '2026-12-14',
      daysRemaining: 22,
      href: '/hr/employees?focus=expiring',
      severity: 'info',
    });
    expect(byId.get('certificates-upcoming')).toMatchObject({
      category: 'certificates',
      bucket: 'within_7d',
      count: 1,
      dueDate: '2026-11-27',
      daysRemaining: 5,
      href: '/hr/employees',
      severity: 'warn',
    });
    expect(byId.get('work-permits-upcoming')).toMatchObject({
      category: 'work_permits',
      bucket: 'days_8_15',
      count: 1,
      dueDate: '2026-12-02',
      daysRemaining: 10,
      href: '/hr/employees',
      severity: 'warn',
    });
    expect(byId.get('pending-approvals')).toMatchObject({
      category: 'pending_approvals',
      bucket: 'attention',
      count: 2,
      dueDate: null,
      href: '/hr/attendance',
      severity: 'warn',
    });
    expect(byId.get('draft-payroll-runs')).toMatchObject({
      category: 'draft_payroll_runs',
      bucket: 'attention',
      count: 1,
      dueDate: null,
      href: '/hr/payroll',
      severity: 'warn',
    });
    expect(byId.get('open-appraisal-cycles')).toMatchObject({
      category: 'open_appraisal_cycles',
      bucket: 'days_16_30',
      count: 1,
      dueDate: '2026-12-10',
      daysRemaining: 18,
      href: '/hr/employees',
      severity: 'info',
    });
    expect(byId.get('missing-onboarding-docs')).toMatchObject({
      category: 'missing_onboarding_docs',
      bucket: 'attention',
      dueDate: null,
      href: '/hr/employees',
      severity: 'warn',
    });
    expect(byId.get('missing-onboarding-docs')!.count).toBeGreaterThanOrEqual(4);
    expect(byId.get('unreturned-offboarding-assets')).toMatchObject({
      category: 'unreturned_offboarding_assets',
      bucket: 'overdue',
      count: 1,
      dueDate: '2026-11-15',
      href: '/hr/employees',
      severity: 'critical',
    });
    expect(byId.get('pending-pit-forms')).toMatchObject({
      category: 'pending_pit_forms',
      bucket: 'attention',
      dueDate: '2027-03-31',
      daysRemaining: null,
      href: '/hr/declarations',
      severity: 'warn',
    });
    expect(byId.get('pending-pit-forms')!.count).toBeGreaterThanOrEqual(1);
    expect(byId.get('pli-01-window')).toMatchObject({
      category: 'pli_01_window',
      bucket: 'days_8_15',
      count: 1,
      dueDate: '2026-12-05',
      daysRemaining: 13,
      href: '/hr/declarations',
      severity: 'info',
    });

    // Bucket counts equal exact sums of item counts per bucket
    const expectedTotal = ownerFeed.items.reduce((s, item) => s + item.count, 0);
    expect(ownerFeed.bucketCounts.total).toBe(expectedTotal);
    expect(ownerFeed.weeklyBrief.length).toBeGreaterThanOrEqual(1);

    // 12. Q1 leave carryover expiry in March 2027 (days_8_15 on 2027-03-20 -> 11 days before 2027-03-31)
    const marchFeed = await o.query<HrActionFeedResult>(o.owner, 'hr.action_feed', {
      now: '2027-03-20T09:00:00+07:00',
    });
    expect(marchFeed.items.find((i) => i.id === 'leave-carryover-upcoming')).toMatchObject({
      category: 'leave_carryover',
      bucket: 'days_8_15',
      dueDate: '2027-03-31',
      daysRemaining: 11,
      href: '/hr/attendance',
      severity: 'warn',
    });

    // legalEntityId filter isolation: branchId only sees branchContractEmp's expired contract + 01/PLI + onboarding payroll blockers
    const branchFeed = await o.query<HrActionFeedResult>(o.owner, 'hr.action_feed', {
      legalEntityId: branchId,
      now: asOf,
    });
    expect(branchFeed.items.map((i) => i.id)).toEqual([
      'contract-renewal-overdue',
      'pli-01-window',
      'hr-onboarding-missing-payroll-fields',
    ]);
    expect(branchFeed.items.find((i) => i.id === 'contract-renewal-overdue')?.count).toBe(1);

    const defaultFeed = await o.query<HrActionFeedResult>(o.owner, 'hr.action_feed', {
      legalEntityId: o.defaultEntityId,
      now: asOf,
    });
    expect(defaultFeed.items.find((i) => i.id === 'contract-renewal-overdue')).toBeUndefined();
    expect(branchContractEmp.employeeId).toBeTruthy();

    // Active L1 department manager scoping: mgrEng sees ONLY deptEng pending_l1 (1) and deptEng
    // probation/contract deadlines linking to /hr/my, without leaking deptSales approvals/deadlines
    // or org-wide admin/owner categories.
    const mgrEngFeed = await o.query<HrActionFeedResult>(o.mgrEng, 'hr.action_feed', { now: asOf });
    expect(zHrActionFeedResult.parse(mgrEngFeed)).toEqual(mgrEngFeed);
    expect(mgrEngFeed.isL1Manager).toBe(true);
    expect(mgrEngFeed.callerRole).toBe('member');
    expect(mgrEngFeed.items).toEqual([
      {
        id: 'probation-upcoming',
        category: 'probation',
        bucket: 'within_7d',
        count: 1,
        dueDate: '2026-11-26',
        daysRemaining: 4,
        href: '/hr/my',
        tabHint: 'probation',
        severity: 'warn',
      },
      {
        id: 'contract-renewal-upcoming',
        category: 'contract_renewal',
        bucket: 'days_16_30',
        count: 1,
        dueDate: '2026-12-14',
        daysRemaining: 22,
        href: '/hr/my',
        tabHint: 'contracts',
        severity: 'info',
      },
      {
        id: 'pending-approvals-l1',
        category: 'pending_approvals',
        bucket: 'attention',
        count: 1,
        dueDate: null,
        daysRemaining: null,
        href: '/hr/my',
        tabHint: 'my_approvals',
        severity: 'warn',
      },
    ]);
    // mgrEng querying branchId (where they manage 0 depts) gets empty feed
    const mgrEngBranchFeed = await o.query<HrActionFeedResult>(o.mgrEng, 'hr.action_feed', {
      legalEntityId: branchId,
      now: asOf,
    });
    expect(mgrEngBranchFeed.isL1Manager).toBe(false);
    expect(mgrEngBranchFeed.items).toEqual([]);

    // Non-manager member and viewer get empty feed
    const nonMgrFeed = await o.query<HrActionFeedResult>(o.nonMgr, 'hr.action_feed', { now: asOf });
    expect(nonMgrFeed.items).toEqual([]);
    expect(nonMgrFeed.bucketCounts.total).toBe(0);
    expect(nonMgrFeed.weeklyBrief).toEqual([]);
    expect(nonMgrFeed.isL1Manager).toBe(false);

    const viewerFeed = await o.query<HrActionFeedResult>(o.viewer, 'hr.action_feed', { now: asOf });
    expect(viewerFeed.items).toEqual([]);
    expect(viewerFeed.bucketCounts.total).toBe(0);
    expect(viewerFeed.weeklyBrief).toEqual([]);

    // Zero PII across all responses
    const serialized = JSON.stringify({ ownerFeed, mgrEngFeed });
    expect(serialized).not.toContain('Canary');
    expect(serialized).not.toContain('Lý do bí mật');
    expect(serialized).not.toContain('21000000');
    expect(serialized).not.toContain(engProbEmp.employeeId);

    // Cross-org isolation
    const otherFeed = await otherOrg.query<HrActionFeedResult>(otherOrg.owner, 'hr.action_feed', { now: asOf });
    expect(otherFeed.items).toEqual([]);

    // Zero audit writes on read
    expect(await countAuditAndWrites()).toBe(auditBefore);

    // Verify hr.payroll.employee.list focus='probation' includes overdue probation employees too
    // (after auditBefore check because employee.list is sensitive: true and writes 1 read-audit event).
    const probationFocusList = await o.query<{ id: string }[]>(o.owner, 'hr.payroll.employee.list', {
      focus: 'probation',
    });
    expect(probationFocusList.map((e) => e.id)).toContain(salesOverdueProbEmp.employeeId);

    // L1 shift_swap_request exclusions:
    // 1) pending swap where L1 manager is target_employee_id is excluded;
    // 2) pending swap involving an erased employee is excluded by shift_swap_employees_active;
    // 3) L1 manager's own self probation is excluded by l1_managed_probation_contract_summary.
    const engMgrEmp = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Canary Eng Manager',
      departmentId: deptEng,
      employment: {
        effectiveFrom: '2026-10-01',
        contractType: 'indefinite',
        probationRoleTier: 'college_or_above',
        probationEndOn: '2026-11-25',
        region: 'I',
        baseWage: '35000000',
        probationWage: '30000000',
      },
    });
    await o.exec(o.owner, 'hr.payroll.employee.link_member', {
      employeeId: engMgrEmp.employeeId,
      userId: o.mgrEng,
    });
    const engPeerEmp = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Canary Eng Peer',
      departmentId: deptEng,
      employment: {
        effectiveFrom: '2010-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '20000000',
      },
    });
    const seedShifts = await o.exec<{ templates: { id: string }[] }>(
      o.owner,
      'hr.shift.template.seed_defaults',
      { legalEntityId: o.defaultEntityId },
    );
    const tplId = seedShifts.templates[0]!.id;
    const assign1 = await o.exec<{ id: string }>(o.owner, 'hr.shift.assignment.upsert', {
      legalEntityId: o.defaultEntityId,
      employeeId: engProbEmp.employeeId,
      shiftTemplateId: tplId,
      workDate: '2026-12-03',
    });
    const assign2 = await o.exec<{ id: string }>(o.owner, 'hr.shift.assignment.upsert', {
      legalEntityId: o.defaultEntityId,
      employeeId: engProbEmp.employeeId,
      shiftTemplateId: tplId,
      workDate: '2026-12-04',
    });
    await o.exec(o.staffEng, 'hr.self.shift_swap.submit', {
      requesterAssignmentId: assign1.id,
      targetEmployeeId: engMgrEmp.employeeId,
      reason: 'Đổi ca với quản lý',
    });
    const feedWithMgrTargetSwap = await o.query<HrActionFeedResult>(o.mgrEng, 'hr.action_feed', { now: asOf });
    expect(feedWithMgrTargetSwap.items.find((i) => i.id === 'pending-approvals-l1')?.count).toBe(1);
    expect(feedWithMgrTargetSwap.items.find((i) => i.id === 'probation-upcoming')).toMatchObject({
      count: 1,
      dueDate: '2026-11-26',
    });

    await o.exec(o.staffEng, 'hr.self.shift_swap.submit', {
      requesterAssignmentId: assign2.id,
      targetEmployeeId: engPeerEmp.employeeId,
      reason: 'Đổi ca với đồng nghiệp',
    });
    const feedWithPeerSwap = await o.query<HrActionFeedResult>(o.mgrEng, 'hr.action_feed', { now: asOf });
    expect(feedWithPeerSwap.items.find((i) => i.id === 'pending-approvals-l1')?.count).toBe(2);

    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee
          SET status = 'ended', ended_on = '2015-01-01'::date, erased_at = now()
        WHERE org_id = $1 AND id = $2`,
      [o.orgId, engPeerEmp.employeeId],
    );
    const feedAfterPeerErased = await o.query<HrActionFeedResult>(o.mgrEng, 'hr.action_feed', { now: asOf });
    expect(feedAfterPeerErased.items.find((i) => i.id === 'pending-approvals-l1')?.count).toBe(1);

    // MODULE_OFF gating: disabling 'hr' rejects runtime query with MODULE_OFF and direct ludy_tenant handler returns empty
    await o.exec(o.owner, 'kernel.org.set_app', { module: 'hr', enabled: false });
    await expect(o.query(o.owner, 'hr.action_feed', { now: asOf })).rejects.toMatchObject({ code: 'MODULE_OFF' });
    await createDb(appPool)
      .transaction()
      .execute(async (trx) => {
        await sql`SELECT ludy_kernel.enter_user_context(${o.orgId}::uuid, ${contextToken(o.owner, o.orgId)}::text)`.execute(
          trx,
        );
        await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);
        const directResult = await hrActionFeed.handler(
          {
            trx,
            orgId: o.orgId,
            role: 'owner',
            actor: asUser(o.owner),
            now: new Date(asOf),
          } as unknown as Parameters<typeof hrActionFeed.handler>[0],
          { windowDays: 30, now: asOf },
        );
        expect(directResult.items).toEqual([]);
        expect(directResult.bucketCounts.total).toBe(0);
      });
  });

  it('hardens ludy_hr.shift_swap_employees_active with role, le_scope, and member visibility checks (#7001)', async () => {
    const o = await setupOrg('Cty Swap Guard');
    const otherLeId = await o.branch('Chi nhánh Ngoài phạm vi');

    const deptEngRes = await o.exec<{ departmentId: string }>(o.owner, 'hr.department.add', {
      legalEntityId: o.defaultEntityId,
      code: 'ENG',
      name: 'Kỹ thuật',
    });
    const deptEng = deptEngRes.departmentId;
    await o.exec(o.owner, 'hr.department.set_manager', { departmentId: deptEng, managerUserId: o.mgrEng });

    const reqEmp = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Swap Requester',
      departmentId: deptEng,
      employment: {
        effectiveFrom: '2025-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '15000000',
      },
    });
    await o.exec(o.owner, 'hr.payroll.employee.link_member', {
      employeeId: reqEmp.employeeId,
      userId: o.staffEng,
    });

    const tgtEmp = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Swap Target',
      departmentId: deptEng,
      employment: {
        effectiveFrom: '2025-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '15000000',
      },
    });
    await o.exec(o.owner, 'hr.payroll.employee.link_member', {
      employeeId: tgtEmp.employeeId,
      userId: o.staffSales,
    });

    const seedShifts = await o.exec<{ templates: { id: string }[] }>(
      o.owner,
      'hr.shift.template.seed_defaults',
      { legalEntityId: o.defaultEntityId },
    );
    const tplId = seedShifts.templates[0]!.id;
    const assignReq = await o.exec<{ id: string }>(o.owner, 'hr.shift.assignment.upsert', {
      legalEntityId: o.defaultEntityId,
      employeeId: reqEmp.employeeId,
      shiftTemplateId: tplId,
      workDate: '2026-12-10',
    });
    const swap = await o.exec<{ id: string }>(o.staffEng, 'hr.self.shift_swap.submit', {
      requesterAssignmentId: assignReq.id,
      targetEmployeeId: tgtEmp.employeeId,
      reason: 'Đổi ca kiểm thử bảo mật',
    });

    // Active operational L1 delegation from dept manager (mgrEng) to mgrSales for today (ICT)
    await adminPool.query(
      `INSERT INTO ludy_hr.approval_delegation (
         org_id, legal_entity_id, delegator_user_id, delegate_user_id,
         starts_on, ends_on, scope, status, created_by
       )
       VALUES (
         $1, $2, $3, $4,
         (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date,
         ((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + 1),
         'hr_operational', 'active', $5
       )`,
      [o.orgId, o.defaultEntityId, o.mgrEng, o.mgrSales, o.owner],
    );

    const callAsUser = async (userId: string): Promise<boolean> =>
      createDb(appPool)
        .transaction()
        .execute(async (trx) => {
          await sql`SELECT ludy_kernel.enter_user_context(${o.orgId}::uuid, ${contextToken(userId, o.orgId)}::text)`.execute(
            trx,
          );
          await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);
          const res = await sql<{ active: boolean }>`
            SELECT ludy_hr.shift_swap_employees_active(${o.orgId}::uuid, ${swap.id}::uuid) AS active
          `.execute(trx);
          return res.rows[0]?.active === true;
        });

    const callWithScopedContext = async (
      userId: string,
      role: 'owner' | 'admin' | 'member',
      leScope: string[] | null,
    ): Promise<boolean> => {
      const client = await adminPool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `SELECT ludy_kernel.ctx_write(jsonb_build_object(
            'v', 1,
            'org', $1::uuid,
            'actor', 'user',
            'user', $2::uuid,
            'role', $3::text,
            'le_scope', $4::jsonb,
            'flags', '[]'::jsonb
          ))`,
          [o.orgId, userId, role, leScope === null ? null : JSON.stringify(leScope)],
        );
        await client.query('SET LOCAL ROLE ludy_tenant');
        const res = await client.query<{ active: boolean }>(
          `SELECT ludy_hr.shift_swap_employees_active($1::uuid, $2::uuid) AS active`,
          [o.orgId, swap.id],
        );
        await client.query('ROLLBACK');
        return res.rows[0]?.active === true;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    };

    // Allowed callers within le_scope:
    expect(await callAsUser(o.owner)).toBe(true);
    expect(await callAsUser(o.admin)).toBe(true);
    expect(await callAsUser(o.staffEng)).toBe(true); // requester participant
    expect(await callAsUser(o.staffSales)).toBe(true); // target participant
    expect(await callAsUser(o.mgrEng)).toBe(true); // active dept manager
    expect(await callAsUser(o.mgrSales)).toBe(true); // active operational L1 delegate

    // Denied callers:
    expect(await callAsUser(o.viewer)).toBe(false); // viewer role blocked
    expect(await callAsUser(o.nonMgr)).toBe(false); // unrelated member blocked

    // LE-restricted callers outside s.legal_entity_id (owner, admin, member, and NULL le_scope):
    expect(await callWithScopedContext(o.owner, 'owner', [otherLeId])).toBe(false);
    expect(await callWithScopedContext(o.owner, 'owner', null)).toBe(false);
    expect(await callWithScopedContext(o.admin, 'admin', [otherLeId])).toBe(false);
    expect(await callWithScopedContext(o.mgrEng, 'member', [otherLeId])).toBe(false);
    expect(await callWithScopedContext(o.staffEng, 'member', [otherLeId])).toBe(false);

    // Restrict mgrEng via real role_assignment to otherLeId and verify enter_user_context returns false:
    await o.exec(
      o.owner,
      'kernel.member.role.assign',
      {
        userId: o.mgrEng,
        roleKey: 'external_accountant',
        legalEntityId: otherLeId,
      },
      asMfa(o.owner),
    );
    expect(await callAsUser(o.mgrEng)).toBe(false);

    // Erased participant -> false even for authorized callers:
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee
          SET status = 'ended', ended_on = '2015-01-01'::date, erased_at = now()
        WHERE org_id = $1 AND id = $2`,
      [o.orgId, tgtEmp.employeeId],
    );
    expect(await callAsUser(o.owner)).toBe(false);
    expect(await callAsUser(o.admin)).toBe(false);
    expect(await callAsUser(o.staffEng)).toBe(false);
    expect(await callAsUser(o.mgrSales)).toBe(false);
  });
});
