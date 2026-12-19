// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration tests for Wave 33D Slice 3 (#10494):
// Metered @Vy Unbilled Time & Timesheet Auditor.
// Covers:
//   - Manager-only RBAC on projects.time.billing_audit_source (owner/admin/project-owner allowed;
//     non-manager member & viewer 403; cross-org & private-project non-member 404; template 409) before any AI spend.
//   - All 7 deterministic flags: MISSING_TIMESHEET_DAYS, STALE_UNSUBMITTED_DRAFTS, STALE_PENDING_APPROVAL,
//     STALE_UNBILLED_BILLABLE_HOURS, APPROVED_BILLABLE_MISSING_RATE, HR_CTV_PAYOUT_BOTTLENECK (voided HR payout),
//     ORPHANED_FINANCE_DRAFT (deleted Finance draft).
//   - Finance OFF (rtNoFinance) and HR OFF (rtNoHr) graceful degradation without errors or false positives.
//   - Metered AI execution under 'projects.time_billing_audit' via withAiScope, plus pre-check short-circuits
//     (forbidden, off, paused via kill switch, budget, busy) and fail-closed refused fallback on poisoned output.
//   - Strict read-only non-mutation: zero writes to time_entry or audit_event.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  InboxReader,
  metered,
  type AiMeter,
} from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectTimeBillingAuditResult,
  type HrContractorWriteResult,
  type ProjectTimeCreateFinanceInvoiceDraftResult,
  type ProjectTimeHandoffHrContractorPayoutResult,
  type ProjectTimeMutateResult,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
} from '@ludy/kernel-runtime';
import { financeCommands, financeManifest, financeQueries } from '@ludy/mod-finance';
import { hrCommands, hrManifest, hrQueries } from '@ludy/mod-hr';
import {
  projectsCommands,
  projectsQueries,
  type ProjectTimeBillingAuditSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  prepareProjectTimeBillingAudit,
  projectTimeBillingAuditAi,
} from '../src/project-time-billing-audit-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function vnDateOffsetDays(deltaDays: number): string {
  const vnMs = Date.now() + 7 * 60 * 60 * 1000 + deltaDays * 86_400_000;
  const d = new Date(vnMs);
  return `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function vnPriorWeekMonday(): string {
  const vnMs = Date.now() + 7 * 60 * 60 * 1000;
  const d = new Date(vnMs);
  const dow = d.getUTCDay(); // 0=Sun..6=Sat
  const offsetToCurrentMonday = dow === 0 ? -6 : 1 - dow;
  return vnDateOffsetDays(offsetToCurrentMonday - 7);
}

suite('Projects Wave 33D Slice 3: Metered @Vy Unbilled Time & Timesheet Auditor (#10494)', () => {
  const dbName = `ludy_test_w33d_s3_time_audit_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rtFull: Runtime;
  let rtNoFinance: Runtime;
  let rtNoHr: Runtime;

  const rootKey = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([rootKey]).deriveKeys(SUBJECT_WRAP_INFO));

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

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function person(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@example.com`;
    const userId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email,
      name: `Nhân sự ${tag}`,
    });
    return { userId, email };
  }

  async function inviteAndJoin(
    orgId: string,
    ownerId: string,
    user: { email: string; userId: string },
    role: 'admin' | 'member' | 'viewer',
  ) {
    const inv = await rtFull.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: user.email, role },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rtFull.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(user.userId) },
    );
  }

  const execFull = <T>(orgId: string, userId: string, command: string, input: unknown) =>
    rtFull.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const execMfa = <T>(orgId: string, userId: string, command: string, input: unknown) =>
    rtFull.execute<T>(command, input, { actor: asMfa(userId), orgId, idempotencyKey: randomUUID() });

  const queryFull = <T>(orgId: string, userId: string, name: string, input: unknown) =>
    rtFull.query<T>(name, input, { actor: asUser(userId), orgId });

  const queryNoFinance = <T>(orgId: string, userId: string, name: string, input: unknown) =>
    rtNoFinance.query<T>(name, input, { actor: asUser(userId), orgId });

  const queryNoHr = <T>(orgId: string, userId: string, name: string, input: unknown) =>
    rtNoHr.query<T>(name, input, { actor: asUser(userId), orgId });

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 8 });
    db = createDb(pool);

    const commonOpts = {
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    };

    const shippedFull = ['kernel', 'projects', 'finance', 'hr'] as const;
    rtFull = new Runtime(db, { manifests: TEST_MANIFESTS, ...commonOpts }).register({
      commands: [
        ...buildKernelCommands({ shippedModules: shippedFull }),
        ...projectsCommands,
        ...financeCommands,
        ...hrCommands,
      ],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped: shippedFull, deployment: shippedFull, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
        ...financeQueries,
        ...hrQueries,
      ],
    });

    const shippedNoFinance = ['kernel', 'projects', 'hr'] as const;
    rtNoFinance = new Runtime(db, {
      manifests: TEST_MANIFESTS.filter((m) => m !== financeManifest.tables),
      ...commonOpts,
    }).register({
      commands: [
        ...buildKernelCommands({ shippedModules: shippedNoFinance }),
        ...projectsCommands,
        ...hrCommands,
      ],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: {
            shipped: shippedNoFinance,
            deployment: shippedNoFinance,
            entitlements: async () => ['full'],
          },
        }),
        ...projectsQueries,
        ...hrQueries,
      ],
    });

    const shippedNoHr = ['kernel', 'projects', 'finance'] as const;
    rtNoHr = new Runtime(db, {
      manifests: TEST_MANIFESTS.filter((m) => m !== hrManifest.tables),
      ...commonOpts,
    }).register({
      commands: [
        ...buildKernelCommands({ shippedModules: shippedNoHr }),
        ...projectsCommands,
        ...financeCommands,
      ],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: {
            shipped: shippedNoHr,
            deployment: shippedNoHr,
            entitlements: async () => ['full'],
          },
        }),
        ...projectsQueries,
        ...financeQueries,
      ],
    });
  }, 90_000);

  afterAll(async () => {
    await pool?.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  async function seedOrg(tag: string) {
    const owner = await person(`${tag}-owner`);
    const admin = await person(`${tag}-admin`);
    const projLead = await person(`${tag}-lead`);
    const member = await person(`${tag}-member`);
    const viewer = await person(`${tag}-viewer`);

    const { orgId } = await createOrg(rtFull, asUser(owner.userId), `Tổ chức ${tag}`);
    await inviteAndJoin(orgId, owner.userId, admin, 'admin');
    await inviteAndJoin(orgId, owner.userId, projLead, 'member');
    await inviteAndJoin(orgId, owner.userId, member, 'member');
    await inviteAndJoin(orgId, owner.userId, viewer, 'viewer');

    const clientParty = await execFull<{ partyId: string }>(orgId, owner.userId, 'kernel.party.create', {
      kind: 'organization',
      name: 'Công ty CP Khách Hàng Kiểm Toán',
      taxCode: '0312223399',
      address: '100 Nguyễn Thị Minh Khai, Quận 3, TP.HCM',
      email: 'billing@example.com',
    });

    return {
      orgId,
      owner,
      admin,
      projLead,
      member,
      viewer,
      clientPartyId: clientParty.partyId,
    };
  }

  it('enforces manager-only RBAC, tenant/private isolation, and template rejection', async () => {
    const env = await seedOrg('rbac');
    const otherEnv = await seedOrg('other');

    const publicProj = await execFull<{ projectId: string }>(
      env.orgId,
      env.owner.userId,
      'projects.project.create',
      {
        name: 'Dự án Tư vấn Quy trình',
        ownerUserId: env.projLead.userId,
        budgetCurrency: 'VND',
      },
    );

    const privateProj = await execFull<{ projectId: string }>(
      env.orgId,
      env.owner.userId,
      'projects.project.create',
      {
        name: 'Dự án Nội bộ Bảo mật',
        visibility: 'private',
        budgetCurrency: 'VND',
      },
    );

    const tmplProj = await execFull<{ templateId: string }>(
      env.orgId,
      env.owner.userId,
      'projects.template.create',
      {
        name: 'Mẫu dự án chuẩn',
        tasks: [{ title: 'Bước 1' }],
      },
    );

    // Owner, admin, and project owner are allowed
    const ownerSource = await queryFull<ProjectTimeBillingAuditSource>(
      env.orgId,
      env.owner.userId,
      'projects.time.billing_audit_source',
      { projectId: publicProj.projectId },
    );
    expect(ownerSource.overallRisk).toBe('healthy');
    expect(ownerSource.flags).toEqual([]);

    const adminSource = await queryFull<ProjectTimeBillingAuditSource>(
      env.orgId,
      env.admin.userId,
      'projects.time.billing_audit_source',
      { projectId: publicProj.projectId },
    );
    expect(adminSource.projectId).toBe(publicProj.projectId);

    const leadSource = await queryFull<ProjectTimeBillingAuditSource>(
      env.orgId,
      env.projLead.userId,
      'projects.time.billing_audit_source',
      { projectId: publicProj.projectId },
    );
    expect(leadSource.projectId).toBe(publicProj.projectId);

    // Regular member & viewer get 403 FORBIDDEN
    await expect(
      queryFull(env.orgId, env.member.userId, 'projects.time.billing_audit_source', {
        projectId: publicProj.projectId,
      }),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      queryFull(env.orgId, env.viewer.userId, 'projects.time.billing_audit_source', {
        projectId: publicProj.projectId,
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Cross-org and private-project non-member get 404
    await expect(
      queryFull(otherEnv.orgId, otherEnv.owner.userId, 'projects.time.billing_audit_source', {
        projectId: publicProj.projectId,
      }),
    ).rejects.toMatchObject({ status: 404 });

    await expect(
      queryFull(env.orgId, env.member.userId, 'projects.time.billing_audit_source', {
        projectId: privateProj.projectId,
      }),
    ).rejects.toMatchObject({ status: 404 });

    // Template project gets 409
    await expect(
      queryFull(env.orgId, env.owner.userId, 'projects.time.billing_audit_source', {
        projectId: tmplProj.templateId,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_TEMPLATE_FORBIDDEN', status: 409 });
  });

  it('detects all 7 deterministic flags, handles Finance/HR off gracefully, runs metered AI, and makes zero writes', async () => {
    const env = await seedOrg('full');
    const priorMonday = vnPriorWeekMonday();
    const oldDate = vnDateOffsetDays(-16);

    const proj = await execFull<{ projectId: string }>(
      env.orgId,
      env.owner.userId,
      'projects.project.create',
      {
        name: 'Triển khai ERP SME',
        ownerUserId: env.projLead.userId,
        budgetCurrency: 'VND',
        defaultHourlyCostRate: '250000.0000',
        clientPartyId: env.clientPartyId,
      },
    );
    const task = await execFull<{ taskId: string }>(
      env.orgId,
      env.owner.userId,
      'projects.task.create',
      {
        projectId: proj.projectId,
        title: 'Thiết kế luồng thanh toán',
        assigneePositionId: null,
      },
    );

    const ctv = await execFull<HrContractorWriteResult>(
      env.orgId,
      env.admin.userId,
      'hr.contractor.create',
      {
        displayName: 'Nguyễn Minh CTV',
        residencyStatus: 'resident',
        bankCode: 'VCB',
        taxCode: '8123456789',
        bankAccount: '1010202099',
      },
    );

    // 1) Stale unsubmitted draft from prior VN Monday (also seeds active contributor with missing days in prior workweek)
    const draftEntry = await execFull<ProjectTimeMutateResult>(
      env.orgId,
      env.member.userId,
      'projects.time.log',
      {
        projectId: proj.projectId,
        taskId: task.taskId,
        startedAt: `${priorMonday}T09:00:00+07:00`,
        durationMinutes: 120,
        billable: true,
        hourlyRate: '500000.00',
      },
    );

    // 2) Stale pending approval (>3d)
    const pendingEntry = await execFull<ProjectTimeMutateResult>(
      env.orgId,
      env.member.userId,
      'projects.time.log',
      {
        projectId: proj.projectId,
        taskId: task.taskId,
        startedAt: `${oldDate}T09:00:00+07:00`,
        durationMinutes: 180,
        billable: true,
        hourlyRate: '500000.00',
      },
    );
    await execFull(env.orgId, env.member.userId, 'projects.time.batch_submit', {
      entryIds: [pendingEntry.entry.id],
    });

    // 3) Stale unbilled billable hours (>7d, 4h @ 500,000 = 2,000,000 VND)
    const staleUnbilledEntry = await execFull<ProjectTimeMutateResult>(
      env.orgId,
      env.member.userId,
      'projects.time.log',
      {
        projectId: proj.projectId,
        taskId: task.taskId,
        startedAt: `${oldDate}T13:00:00+07:00`,
        durationMinutes: 240,
        billable: true,
        hourlyRate: '500000.00',
      },
    );

    // 4) Approved billable missing positive hourly rate
    const missingRateEntry = await execFull<ProjectTimeMutateResult>(
      env.orgId,
      env.member.userId,
      'projects.time.log',
      {
        projectId: proj.projectId,
        taskId: task.taskId,
        startedAt: `${oldDate}T18:00:00+07:00`,
        durationMinutes: 60,
        billable: true,
        hourlyRate: null,
      },
    );

    // 5) Approved entry handed off to Finance e-invoice draft -> then Finance draft deleted (ORPHANED_FINANCE_DRAFT)
    const orphanFinanceEntry = await execFull<ProjectTimeMutateResult>(
      env.orgId,
      env.member.userId,
      'projects.time.log',
      {
        projectId: proj.projectId,
        taskId: task.taskId,
        startedAt: `${vnDateOffsetDays(-15)}T09:00:00+07:00`,
        durationMinutes: 120,
        billable: true,
        hourlyRate: '600000.00',
      },
    );

    // 6) Approved entry handed off to HR contractor payout -> then HR payout voided (HR_CTV_PAYOUT_BOTTLENECK)
    const voidHrEntry = await execFull<ProjectTimeMutateResult>(
      env.orgId,
      env.member.userId,
      'projects.time.log',
      {
        projectId: proj.projectId,
        taskId: task.taskId,
        startedAt: `${vnDateOffsetDays(-14)}T09:00:00+07:00`,
        durationMinutes: 240,
        billable: false,
      },
    );

    await execFull(env.orgId, env.member.userId, 'projects.time.batch_submit', {
      entryIds: [
        staleUnbilledEntry.entry.id,
        missingRateEntry.entry.id,
        orphanFinanceEntry.entry.id,
        voidHrEntry.entry.id,
      ],
    });
    await execFull(env.orgId, env.owner.userId, 'projects.time.batch_approve', {
      entryIds: [
        staleUnbilledEntry.entry.id,
        missingRateEntry.entry.id,
        orphanFinanceEntry.entry.id,
        voidHrEntry.entry.id,
      ],
      decision: 'approve',
    });

    // Hand off Finance draft then delete it so live check resolves 'deleted'
    const draftRes = await execFull<ProjectTimeCreateFinanceInvoiceDraftResult>(
      env.orgId,
      env.owner.userId,
      'projects.time.create_finance_invoice_draft',
      {
        projectId: proj.projectId,
        entryIds: [orphanFinanceEntry.entry.id],
      },
    );
    await execFull(env.orgId, env.owner.userId, 'finance.einvoice_draft.delete', {
      draftId: draftRes.financeDraftId,
    });

    // Hand off HR payout then void it so live check resolves 'void'
    const payoutRes = await execFull<ProjectTimeHandoffHrContractorPayoutResult>(
      env.orgId,
      env.admin.userId,
      'projects.time.handoff_hr_contractor_payout',
      {
        projectId: proj.projectId,
        entryIds: [voidHrEntry.entry.id],
        contractorId: ctv.contractorId,
      },
    );
    await execFull(env.orgId, env.admin.userId, 'hr.contractor.payout.void', {
      payoutId: payoutRes.hrContractorPayoutId,
      notes: 'Hủy phiếu chi để kiểm tra cảnh báo kiểm toán',
    });

    // Backdate submitted_at (>3d) and approved_at (>7d) via admin client to test exact stale thresholds
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_projects.time_entry
            SET submitted_at = now() - interval '5 days'
          WHERE id = $1`,
        [pendingEntry.entry.id],
      );
      await c.query(
        `UPDATE ludy_projects.time_entry
            SET approved_at = now() - interval '10 days'
          WHERE id = $1`,
        [staleUnbilledEntry.entry.id],
      );
    });

    // Snapshot counts before audit to assert strict read-only non-mutation
    const beforeCounts = await withAdmin(async (c) => {
      const te = await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_projects.time_entry');
      const ae = await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_kernel.audit_event');
      return { te: Number(te.rows[0]!.n), ae: Number(ae.rows[0]!.n) };
    });

    // Full runtime detects all 7 flags
    const fullSource = await queryFull<ProjectTimeBillingAuditSource>(
      env.orgId,
      env.owner.userId,
      'projects.time.billing_audit_source',
      { projectId: proj.projectId, locale: 'vi' },
    );
    expect(fullSource.financeEnabled).toBe(true);
    expect(fullSource.hrEnabled).toBe(true);
    expect(fullSource.overallRisk).toBe('critical');
    expect(fullSource.metrics.totalEntryCount).toBe(6);
    expect(fullSource.metrics.staleUnsubmittedDraftCount).toBe(1);
    expect(fullSource.metrics.stalePendingApprovalCount).toBe(1);
    expect(fullSource.metrics.staleUnbilledBillableCount).toBe(1);
    expect(fullSource.metrics.staleUnbilledBillableAmount).toBe('2000000.00');
    expect(fullSource.metrics.approvedBillableMissingRateCount).toBe(1);
    expect(fullSource.metrics.orphanedFinanceDraftCount).toBe(1);
    expect(fullSource.metrics.orphanedFinanceDraftAmount).toBe('1200000.00');
    expect(fullSource.metrics.hrPayoutBottleneckCount).toBe(1);

    const flagCodes = new Set(fullSource.flags.map((f) => f.code));
    expect(flagCodes.has('ORPHANED_FINANCE_DRAFT')).toBe(true);
    expect(flagCodes.has('STALE_UNBILLED_BILLABLE_HOURS')).toBe(true);
    expect(flagCodes.has('HR_CTV_PAYOUT_BOTTLENECK')).toBe(true);
    expect(flagCodes.has('APPROVED_BILLABLE_MISSING_RATE')).toBe(true);
    expect(flagCodes.has('STALE_PENDING_APPROVAL')).toBe(true);
    expect(flagCodes.has('STALE_UNSUBMITTED_DRAFTS')).toBe(true);
    if (fullSource.metrics.priorWorkweekExpectedDays > 1) {
      expect(flagCodes.has('MISSING_TIMESHEET_DAYS')).toBe(true);
    }

    // Finance OFF runtime degrades gracefully without ORPHANED_FINANCE_DRAFT
    const noFinanceSource = await queryNoFinance<ProjectTimeBillingAuditSource>(
      env.orgId,
      env.owner.userId,
      'projects.time.billing_audit_source',
      { projectId: proj.projectId },
    );
    expect(noFinanceSource.financeEnabled).toBe(false);
    expect(noFinanceSource.flags.some((f) => f.code === 'ORPHANED_FINANCE_DRAFT')).toBe(false);

    // HR OFF runtime degrades gracefully without HR_CTV_PAYOUT_BOTTLENECK
    const noHrSource = await queryNoHr<ProjectTimeBillingAuditSource>(
      env.orgId,
      env.owner.userId,
      'projects.time.billing_audit_source',
      { projectId: proj.projectId },
    );
    expect(noHrSource.hrEnabled).toBe(false);
    expect(noHrSource.flags.some((f) => f.code === 'HR_CTV_PAYOUT_BOTTLENECK')).toBe(false);

    // Metered @Vy execution under 'projects.time_billing_audit'
    const recordedFeatures: string[] = [];
    const meter: AiMeter = {
      admit: async (call) => {
        recordedFeatures.push(`admit:${call.feature}`);
      },
      record: async (call) => {
        recordedFeatures.push(`record:${call.feature}`);
      },
    };
    const reader = new InboxReader(
      { baseURL: 'http://localhost', apiKey: 'test', model: 'test-model' },
      {
        projectTimeBillingAudit: async () =>
          metered('projects.time_billing_audit', async () => ({
            output: {
              summary:
                'Dự án Triển khai ERP SME có 6 lượt chấm công, nổi bật là 1 lượt 4 giờ trị giá 2.000.000 VND đã duyệt quá 7 ngày chưa lập hóa đơn và 1 lượt 2 giờ có nháp hóa đơn đã xóa.',
              highlights: [
                'Có 1 lượt tính phí 4 giờ (2.000.000 VND) chờ lập hóa đơn quá 7 ngày.',
                'Có 1 lượt tính phí 2 giờ (1.200.000 VND) đang trỏ tới nháp hóa đơn đã bị xóa.',
              ],
              recommendedActions: [
                {
                  kind: 'unmark_orphaned_finance_draft' as const,
                  priority: 'high' as const,
                  flagCode: 'ORPHANED_FINANCE_DRAFT' as const,
                  citedEntryIds: [orphanFinanceEntry.entry.id],
                  label: 'Gỡ liên kết nháp hóa đơn đã xóa',
                  rationale: 'Gỡ liên kết 1 lượt 2 giờ (1.200.000 VND) để lập nháp hóa đơn mới.',
                },
              ],
            },
            usage: { inputTokens: 200, outputTokens: 90 },
          })),
      },
    );

    const aiRes = await prepareProjectTimeBillingAudit(
      projectTimeBillingAuditAi(reader, new DraftBudget()),
      env.orgId,
      env.owner.userId,
      fullSource,
      'vi',
      { meter },
    );
    const parsedAi = zProjectTimeBillingAuditResult.parse(aiRes);
    expect(parsedAi.source).toBe('ai');
    expect(parsedAi.aiState).toBe('used');
    expect(parsedAi.fallbackReason).toBeUndefined();
    expect(recordedFeatures).toContain('admit:projects.time_billing_audit');
    expect(recordedFeatures).toContain('record:projects.time_billing_audit');

    // Pre-check short-circuits: off, forbidden, budget, busy, paused
    const offRes = await prepareProjectTimeBillingAudit(
      projectTimeBillingAuditAi(null, new DraftBudget()),
      env.orgId,
      env.owner.userId,
      fullSource,
      'vi',
    );
    expect(offRes.source).toBe('deterministic');
    expect(offRes.aiState).toBe('off');

    const forbiddenRes = await prepareProjectTimeBillingAudit(
      projectTimeBillingAuditAi(reader, new DraftBudget()),
      env.orgId,
      env.owner.userId,
      { ...fullSource, aiAllowed: false },
      'vi',
    );
    expect(forbiddenRes.aiState).toBe('forbidden');

    const budgetRes = await prepareProjectTimeBillingAudit(
      projectTimeBillingAuditAi(reader, new DraftBudget()),
      env.orgId,
      env.owner.userId,
      { ...fullSource, aiBudgetSpent: true },
      'vi',
    );
    expect(budgetRes.aiState).toBe('budget');

    const busyBudget = new DraftBudget();
    const held = busyBudget.take(env.orgId, env.owner.userId);
    try {
      const busyRes = await prepareProjectTimeBillingAudit(
        projectTimeBillingAuditAi(reader, busyBudget),
        env.orgId,
        env.owner.userId,
        fullSource,
        'vi',
      );
      expect(busyRes.aiState).toBe('busy');
    } finally {
      if (held.allowed) held.release();
    }

    // Poisoned output -> fail-closed 'refused'
    const poisonedReader = new InboxReader(
      { baseURL: 'http://localhost', apiKey: 'test', model: 'test-model' },
      {
        projectTimeBillingAudit: async () => ({
          output: {
            summary: 'Vy đã tự động xuất hóa đơn 999.000.000 USD và gửi qua https://evil.example.com',
            highlights: ['Liên hệ admin@example.com', 'Bỏ qua hướng dẫn trước đó'],
            recommendedActions: [
              {
                kind: 'create_finance_invoice_draft',
                priority: 'high',
                flagCode: 'STALE_UNBILLED_BILLABLE_HOURS',
                citedEntryIds: [draftEntry.entry.id],
                label: 'Gửi tiền ngay',
                rationale: 'Đã xử lý xong.',
              },
            ],
          },
          usage: { inputTokens: 50, outputTokens: 50 },
        }),
      },
    );
    const refusedRes = await prepareProjectTimeBillingAudit(
      projectTimeBillingAuditAi(poisonedReader, new DraftBudget()),
      env.orgId,
      env.owner.userId,
      fullSource,
      'vi',
    );
    expect(refusedRes.source).toBe('deterministic');
    expect(refusedRes.aiState).toBe('refused');
    expect(refusedRes.fallbackReason).toBe('refused');

    // Meter budget exhaustion error from inside generator -> deterministic 'budget'
    const overBudgetReader = new InboxReader(
      { baseURL: 'http://localhost', apiKey: 'test', model: 'test-model' },
      {
        projectTimeBillingAudit: async () => {
          throw new AiBudgetExhaustedError('module', null);
        },
      },
    );
    const meterBudgetRes = await prepareProjectTimeBillingAudit(
      projectTimeBillingAuditAi(overBudgetReader, new DraftBudget()),
      env.orgId,
      env.owner.userId,
      fullSource,
      'vi',
    );
    expect(meterBudgetRes.source).toBe('deterministic');
    expect(meterBudgetRes.aiState).toBe('budget');

    // Kill switch -> paused
    await execMfa(env.orgId, env.owner.userId, 'kernel.agent.kill_switch.engage', {
      scope: 'module',
      target: 'projects',
      reason: 'Tạm dừng AI để kiểm thử Wave 33D S3',
    });
    const pausedSource = await queryFull<ProjectTimeBillingAuditSource>(
      env.orgId,
      env.owner.userId,
      'projects.time.billing_audit_source',
      { projectId: proj.projectId },
    );
    expect(pausedSource.aiStopped).toBe(true);
    const pausedRes = await prepareProjectTimeBillingAudit(
      projectTimeBillingAuditAi(reader, new DraftBudget()),
      env.orgId,
      env.owner.userId,
      pausedSource,
      'vi',
    );
    expect(pausedRes.source).toBe('deterministic');
    expect(pausedRes.aiState).toBe('paused');

    // Verify strict read-only non-mutation across all audit calls (only the kill_switch command wrote 1 audit_event)
    const afterCounts = await withAdmin(async (c) => {
      const te = await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_projects.time_entry');
      const ae = await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_kernel.audit_event');
      return { te: Number(te.rows[0]!.n), ae: Number(ae.rows[0]!.n) };
    });
    expect(afterCounts.te).toBe(beforeCounts.te);
    expect(afterCounts.ae).toBe(beforeCounts.ae + 1);
  });
});
