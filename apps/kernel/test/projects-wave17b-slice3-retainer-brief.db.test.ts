// SPDX-License-Identifier: AGPL-3.0-only
// Wave 17B Slice 3 (Refs #8348, Refs #8338):
//   - Exact decimal.js monthly retainer rollover carry-in / carry-out across surplus & overage months
//   - projects.budget.health_inputs & prepareProjectBudgetHealthBrief deterministic AI-off parity + metered Vy path + counts-only PII-free metadata
//   - #2604 private-project RLS, template exclusion, viewer role AI gate, and org_id tenancy isolation.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AiBudgetExhaustedError, InboxReader, withAiScope, type AiConfig, type AiMeter } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  DEFAULT_TIME_ZONE,
  zProjectBudgetHealthBriefResult,
  zProjectRetainerRolloverResult,
  zonedDate,
  type ProjectRetainerRolloverResult,
  type ProjectTimeMutateResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  buildRetainerMonthWindow,
  projectsCommands,
  projectsQueries,
  type ProjectBudgetHealthInputsSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { prepareProjectBudgetHealthBrief, projectBudgetHealthAi } from '../src/project-budget-health-ai.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const TEST_AI_CONFIG: AiConfig = {
  baseUrl: 'http://127.0.0.1:9/v1',
  apiKey: 'test-key',
  model: 'test-model',
};

suite('Wave 17B Slice 3: Monthly Retainer Rollover & @Vy Budget Risk Brief (Refs #8348, #8338)', () => {
  const dbName = `ludy_test_proj_retainer_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function person(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@proj-retainer.test`;
    const userId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email,
      name: `Person ${tag}`,
    });
    return { userId, email };
  }

  async function inviteAndJoin(
    orgId: string,
    ownerId: string,
    user: { email: string; userId: string },
    role: 'admin' | 'member' | 'viewer',
  ) {
    const inv = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: user.email, role },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(user.userId) },
    );
  }

  const exec = <T>(orgId: string, userId: string, command: string, input: unknown) =>
    rt.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const query = <T>(orgId: string, userId: string, name: string, input: unknown) =>
    rt.query<T>(name, input, { actor: asUser(userId), orgId });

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

    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    db = createDb(pool);
    const shipped = ['kernel', 'projects'] as const;
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [...buildKernelCommands({ shippedModules: shipped }), ...projectsCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped, deployment: shipped, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
      ],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await root.end();
    }
  });

  it('computes exact decimal.js monthly retainer rollover carry-in/carry-out across surplus and overage months', async () => {
    const owner = await person('owner-retainer');
    const org = await createOrg(rt, asUser(owner.userId), 'Retainer Studio');

    const { projectId } = await exec<{ projectId: string }>(org.orgId, owner.userId, 'projects.project.create', {
      name: 'Gói bảo trì định kỳ',
      billingMode: 'retainer',
      budgetAmount: '10000000.00',
      budgetCurrency: 'VND',
      budgetHours: '10.00',
    });

    const todayVn = zonedDate(DEFAULT_TIME_ZONE, Date.now());
    const { monthKeys } = buildRetainerMonthWindow(todayVn, 3, DEFAULT_TIME_ZONE);
    const [m0, m1, m2] = monthKeys as [string, string, string];

    // Month M-2: 6.50h billable @ 1,000,000 VND/h -> carryIn 0.00, quota 10.00, netDelta +3.50, carryOut +3.50
    await exec<ProjectTimeMutateResult>(org.orgId, owner.userId, 'projects.time.log', {
      projectId,
      startedAt: `${m0}-10T02:00:00+07:00`,
      durationMinutes: 390,
      billable: true,
      hourlyRate: '1000000.00',
      note: 'Bảo trì định kỳ tháng đầu',
    });

    // Month M-1: 15.00h billable @ 1,000,000 VND/h -> carryIn +3.50, quota 10.00, netDelta -5.00, carryOut -1.50 (overage!)
    await exec<ProjectTimeMutateResult>(org.orgId, owner.userId, 'projects.time.log', {
      projectId,
      startedAt: `${m1}-12T02:00:00+07:00`,
      durationMinutes: 900,
      billable: true,
      hourlyRate: '1000000.00',
      note: 'Nâng cấp mở rộng tính năng',
    });

    // Month M: 9.00h billable (marked billed) + 12.00h non-billable (excluded from retainer quota burn, drives non-billable ratio)
    const m2Billable = await exec<ProjectTimeMutateResult>(org.orgId, owner.userId, 'projects.time.log', {
      projectId,
      startedAt: `${m2}-01T02:00:00+07:00`,
      durationMinutes: 540,
      billable: true,
      hourlyRate: '1000000.00',
      note: 'Hỗ trợ vận hành tháng hiện tại',
    });
    await exec(org.orgId, owner.userId, 'projects.time.mark_billed', {
      projectId,
      entryIds: [m2Billable.entry.id],
      invoiceRef: 'INV-RET-001',
    });
    await exec<ProjectTimeMutateResult>(org.orgId, owner.userId, 'projects.time.log', {
      projectId,
      startedAt: `${m2}-01T03:00:00+07:00`,
      durationMinutes: 720,
      billable: false,
      note: 'Họp nội bộ và rà soát kỹ thuật',
    });

    const rollover = await query<ProjectRetainerRolloverResult>(
      org.orgId,
      owner.userId,
      'projects.budget.retainer_rollover',
      { projectId, months: 3, timeZone: DEFAULT_TIME_ZONE },
    );

    expect(zProjectRetainerRolloverResult.parse(rollover)).toBeTruthy();
    expect(rollover.billingMode).toBe('retainer');
    expect(rollover.monthlyQuotaHours).toBe('10.00');
    expect(rollover.monthlyQuotaAmount).toBe('10000000.00');
    expect(rollover.periods).toHaveLength(3);

    expect(rollover.periods[0]).toMatchObject({
      month: m0,
      allocatedHours: '10.00',
      usedBillableHours: '6.50',
      usedNonBillableHours: '0.00',
      carryInHours: '0.00',
      netDeltaHours: '3.50',
      carryOutHours: '3.50',
      utilizationPercent: '65.0',
      allocatedAmount: '10000000.00',
      usedAmount: '6500000.00',
      carryInAmount: '0.00',
      carryOutAmount: '3500000.00',
      unbilledAmount: '6500000.00',
      overage: false,
    });

    expect(rollover.periods[1]).toMatchObject({
      month: m1,
      allocatedHours: '10.00',
      usedBillableHours: '15.00',
      carryInHours: '3.50',
      netDeltaHours: '-5.00',
      carryOutHours: '-1.50',
      utilizationPercent: '150.0',
      usedAmount: '15000000.00',
      carryInAmount: '3500000.00',
      carryOutAmount: '-1500000.00',
      unbilledAmount: '15000000.00',
      overage: true,
    });

    expect(rollover.periods[2]).toMatchObject({
      month: m2,
      allocatedHours: '10.00',
      usedBillableHours: '9.00',
      usedNonBillableHours: '12.00',
      carryInHours: '-1.50',
      netDeltaHours: '1.00',
      carryOutHours: '-0.50',
      utilizationPercent: '90.0',
      usedAmount: '9000000.00',
      carryInAmount: '-1500000.00',
      carryOutAmount: '-500000.00',
      unbilledAmount: '0.00',
      overage: true,
    });

    expect(rollover.currentRolloverHours).toBe('-0.50');
    expect(rollover.currentRolloverAmount).toBe('-500000.00');
    expect(rollover.overageWarning).toBe(true);
  });

  it('delivers deterministic AI-off parity, metered @Vy brief with PII-free runMeta, viewer gate, and budget fallback', async () => {
    const owner = await person('owner-brief');
    const viewer = await person('viewer-brief');
    const org = await createOrg(rt, asUser(owner.userId), 'Advisory Co');
    await inviteAndJoin(org.orgId, owner.userId, viewer, 'viewer');

    const { projectId } = await exec<{ projectId: string }>(org.orgId, owner.userId, 'projects.project.create', {
      name: 'Dự án Tư vấn Q4',
      billingMode: 'retainer',
      budgetAmount: '10000000.00',
      budgetCurrency: 'VND',
      budgetHours: '10.00',
    });

    await exec(org.orgId, owner.userId, 'projects.milestone.create', {
      projectId,
      name: 'Cột mốc bàn giao đợt 1',
    });

    await exec(org.orgId, owner.userId, 'projects.task.create', {
      projectId,
      title: 'Nghiệm thu giao diện',
      assigneePositionId: null,
      due: '2020-01-15T10:00:00.000Z',
    });

    const todayVn = zonedDate(DEFAULT_TIME_ZONE, Date.now());
    const { monthKeys } = buildRetainerMonthWindow(todayVn, 1, DEFAULT_TIME_ZONE);
    const currentMonth = monthKeys[0]!;

    // Log 9h billable (90% burn) + 6h non-billable (40% non-billable ratio -> scope creep!)
    await exec(org.orgId, owner.userId, 'projects.time.log', {
      projectId,
      startedAt: `${currentMonth}-01T02:00:00+07:00`,
      durationMinutes: 540,
      billable: true,
      hourlyRate: '1000000.00',
      note: 'Triển khai tính năng',
    });
    await exec(org.orgId, owner.userId, 'projects.time.log', {
      projectId,
      startedAt: `${currentMonth}-01T03:00:00+07:00`,
      durationMinutes: 360,
      billable: false,
      note: 'Họp chỉnh yêu cầu ngoài phạm vi',
    });

    const ownerSource = await query<ProjectBudgetHealthInputsSource>(
      org.orgId,
      owner.userId,
      'projects.budget.health_inputs',
      { projectId, months: 6, timeZone: DEFAULT_TIME_ZONE },
    );

    expect(ownerSource.aiAllowed).toBe(true);
    expect(ownerSource.metrics.burnPct).toBe('90.0');
    expect(ownerSource.metrics.nonBillableRatioPct).toBe('40.0');
    expect(ownerSource.metrics.unbilledAmount).toBe('9000000.00');
    expect(ownerSource.metrics.overdueTaskCount).toBe(1);
    expect(ownerSource.metrics.scopeCreepSignal).toBe(true);
    expect(ownerSource.metrics.scopeCreepReasons).toContain('non_billable_ratio_high');
    expect(ownerSource.metrics.scopeCreepReasons).toContain('budget_burn_high');
    expect(ownerSource.metrics.scopeCreepReasons).toContain('overdue_tasks');
    expect(ownerSource.milestoneLabels).toEqual(['Cột mốc bàn giao đợt 1']);

    // 1) AI-off deterministic path
    const offBrief = await prepareProjectBudgetHealthBrief(
      projectBudgetHealthAi(null, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 60 })),
      org.orgId,
      owner.userId,
      ownerSource,
      'vi',
    );
    expect(zProjectBudgetHealthBriefResult.parse(offBrief)).toBeTruthy();
    expect(offBrief.usedAi).toBe(false);
    expect(offBrief.aiState).toBe('off');
    expect(offBrief.tainted).toBe(false);
    expect(offBrief.riskStatus).toBe('watch');
    expect(offBrief.summaryBullets).toHaveLength(3);
    expect(offBrief.draftSuggestion).toContain('9.000.000');
    expect(offBrief.runMeta).toEqual({
      periodCount: 6,
      overdueTaskCount: 1,
      milestoneCount: 1,
      usedAi: false,
    });

    // 2) Metered @Vy path through InboxReader + AiMeter
    let meteredCalls = 0;
    const fakeMeter: AiMeter = {
      admit: async () => undefined,
      record: async () => undefined,
    };
    const reader = new InboxReader(TEST_AI_CONFIG, {
      projectBudgetHealthBrief: async () => {
        meteredCalls += 1;
        return {
          output: {
            sentences: [
              'Dự án đã dùng 90% hạn mức với 9 giờ tính phí và 9.000.000 VND chưa lập hóa đơn.',
              'Tỷ lệ giờ không tính phí đạt 40% (6 trên 15 giờ), cho thấy tín hiệu phát sinh ngoài phạm vi.',
              'Cần xử lý 1 việc quá hạn và chốt hóa đơn nháp trước khi triển khai thêm.',
            ],
            draftSuggestion: 'Đề xuất dòng hóa đơn nháp: dịch vụ tư vấn 9 giờ trị giá 9.000.000 VND.',
          },
          usage: { inputTokens: 120, outputTokens: 80 },
        };
      },
    });
    const aiBrief = await withAiScope({ orgId: org.orgId, meter: fakeMeter }, () =>
      prepareProjectBudgetHealthBrief(
        projectBudgetHealthAi(
          { projectBudgetHealthBrief: reader.projectBudgetHealthBrief.bind(reader) },
          new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 60 }),
        ),
        org.orgId,
        owner.userId,
        ownerSource,
        'vi',
      ),
    );
    expect(meteredCalls).toBe(1);
    expect(zProjectBudgetHealthBriefResult.parse(aiBrief)).toBeTruthy();
    expect(aiBrief.usedAi).toBe(true);
    expect(aiBrief.aiState).toBe('used');
    expect(aiBrief.tainted).toBe(true);
    expect(aiBrief.riskStatus).toBe('watch');
    expect(aiBrief.runMeta).toEqual({
      periodCount: 6,
      overdueTaskCount: 1,
      milestoneCount: 1,
      usedAi: true,
    });

    // 3) Budget-exhausted fallback preserves deterministic output cleanly
    const budgetBrief = await prepareProjectBudgetHealthBrief(
      projectBudgetHealthAi(
        {
          projectBudgetHealthBrief: async () => {
            throw new AiBudgetExhaustedError('module', null);
          },
        },
        new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 60 }),
      ),
      org.orgId,
      owner.userId,
      ownerSource,
      'vi',
    );
    expect(budgetBrief.usedAi).toBe(false);
    expect(budgetBrief.aiState).toBe('budget');
    expect(budgetBrief.summaryBullets).toHaveLength(3);

    // 4) Viewer role is strictly denied AI spend (aiAllowed === false -> aiState === 'forbidden')
    const viewerSource = await query<ProjectBudgetHealthInputsSource>(
      org.orgId,
      viewer.userId,
      'projects.budget.health_inputs',
      { projectId, months: 6, timeZone: DEFAULT_TIME_ZONE },
    );
    expect(viewerSource.aiAllowed).toBe(false);
    const viewerBrief = await prepareProjectBudgetHealthBrief(
      projectBudgetHealthAi(
        { projectBudgetHealthBrief: reader.projectBudgetHealthBrief.bind(reader) },
        new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 60 }),
      ),
      org.orgId,
      viewer.userId,
      viewerSource,
      'vi',
    );
    expect(viewerBrief.usedAi).toBe(false);
    expect(viewerBrief.aiState).toBe('forbidden');
    expect(meteredCalls).toBe(1);
  });

  it('enforces #2604 private-project RLS, template exclusion, and cross-org isolation', async () => {
    const ownerA = await person('owner-a');
    const memberA = await person('member-a');
    const ownerB = await person('owner-b');
    const orgA = await createOrg(rt, asUser(ownerA.userId), 'Org A Retainer');
    const orgB = await createOrg(rt, asUser(ownerB.userId), 'Org B Retainer');
    await inviteAndJoin(orgA.orgId, ownerA.userId, memberA, 'member');

    const { projectId: privateProjectId } = await exec<{ projectId: string }>(
      orgA.orgId,
      ownerA.userId,
      'projects.project.create',
      {
        name: 'Dự án mật Retainer',
        visibility: 'private',
        memberUserIds: [ownerA.userId],
        billingMode: 'retainer',
        budgetHours: '20.00',
      },
    );

    const { templateId } = await exec<{ templateId: string }>(orgA.orgId, ownerA.userId, 'projects.template.create', {
      name: 'Mẫu dự án Retainer',
      tasks: [{ title: 'Việc mẫu' }],
    });

    // Excluded member in same org cannot read private project rollover or health_inputs
    await expect(
      query(orgA.orgId, memberA.userId, 'projects.budget.retainer_rollover', { projectId: privateProjectId }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });
    await expect(
      query(orgA.orgId, memberA.userId, 'projects.budget.health_inputs', { projectId: privateProjectId }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

    // Cross-org isolation: ownerB cannot read orgA project
    await expect(
      query(orgB.orgId, ownerB.userId, 'projects.budget.retainer_rollover', { projectId: privateProjectId }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });
    await expect(
      query(orgB.orgId, ownerB.userId, 'projects.budget.health_inputs', { projectId: privateProjectId }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

    // Templates are refused cleanly
    await expect(
      query(orgA.orgId, ownerA.userId, 'projects.budget.retainer_rollover', { projectId: templateId }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });
  });
});
