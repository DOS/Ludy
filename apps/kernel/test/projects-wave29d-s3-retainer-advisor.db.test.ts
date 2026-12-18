// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration tests for Wave 29D Slice 3 (#9793, Refs #9790):
//   - Layer 1: projects.today emits PII-free milestonePendingAcceptance and milestoneBillingOverdue alerts
//     strictly for managers on caller-visible projects (zero private-project existence oracle #2604/#4449,
//     ordinary member & viewer get zero retainer-advisor Today alerts, single-currency amount vs multi-currency omitted,
//     task-completion auto-pending and accepted > 7d stale overdue rules).
//   - Layer 2: projects.portfolio.overview returns manager-only milestoneBillingSummary (null for non-managers)
//     and strictly per-currency activeRetainerProjects rollup (never sums VND + USD).
//   - Layer 3: projects.retainer.advisor_inputs & prepareProjectRetainerAdvisor:
//     * Viewer denied AI spend (aiState: 'forbidden', zero AI calls, zero financial data leaked)
//     * Ordinary non-managing member gets empty billable inputs
//     * AI-off deterministic VI/EN brief with exact per-currency totals
//     * AI-on metered path via withAiScope under feature 'projects.retainer_advisor' (zero PII in meter)
//     * AiBudgetExhaustedError fallback -> aiState: 'budget'
//     * Cross-org isolation.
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
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  vietnamToday,
  zProjectRetainerAdvisorResult,
  type ProjectMilestoneMutateResult,
  type ProjectPortfolioOverviewResult,
  type TodayItem,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey } from '@ludy/kernel-runtime';
import {
  projectsCommands,
  projectsQueries,
  type ProjectRetainerAdvisorInputs,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  prepareProjectRetainerAdvisor,
  projectRetainerAdvisorAi,
} from '../src/project-retainer-advisor-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Projects Wave 29D Slice 3: Cash-Gap Today Alerts, Portfolio Cash-Loop & @Vy Advisor (#9793)', () => {
  const dbName = `ludy_test_w28a_s3_retainer_advisor_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });

  beforeAll(async () => {
    const rootPool = new pg.Client({ connectionString: ADMIN as string });
    await rootPool.connect();
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });

    const root = parseVaultKey(randomBytes(32).toString('base64'));
    const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
  }, 420_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = new pg.Client({ connectionString: ADMIN });
    await rootPool.connect();
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('enforces PII-free Today retainer-advisor alerts, manager-only redaction, zero private-project oracle, per-currency Portfolio rollup, viewer AI denial, metered Vy brief, and cross-org isolation', async () => {
    const db = createDb(appPool);
    const tag = randomUUID().slice(0, 8);
    const owner = await upsertIdentity(db, {
      issuer: 'w28as3',
      subject: `owner-${tag}`,
      email: `owner-${tag}@w28as3.test`,
      name: 'Owner',
    });
    const ordinaryMember = await upsertIdentity(db, {
      issuer: 'w28as3',
      subject: `member-${tag}`,
      email: `member-${tag}@w28as3.test`,
      name: 'Ordinary Member',
    });
    const projectOwnerMember = await upsertIdentity(db, {
      issuer: 'w28as3',
      subject: `pm-${tag}`,
      email: `pm-${tag}@w28as3.test`,
      name: 'Project Owner Member',
    });
    const viewer = await upsertIdentity(db, {
      issuer: 'w28as3',
      subject: `viewer-${tag}`,
      email: `viewer-${tag}@w28as3.test`,
      name: 'Viewer',
    });
    const otherOrgOwner = await upsertIdentity(db, {
      issuer: 'w28as3',
      subject: `other-${tag}`,
      email: `other-${tag}@w28as3.test`,
      name: 'Other Org Owner',
    });

    const { orgId } = await createOrg(rt, asUser(owner), `W28A S3 Org ${tag}`);
    const { orgId: otherOrgId } = await createOrg(rt, asUser(otherOrgOwner), `W28A S3 Other ${tag}`);

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, ordinaryMember, projectOwnerMember, viewer],
    );

    const exec = <O>(uid: string, cmd: string, input: unknown, targetOrgId = orgId) =>
      rt.execute<O>(cmd, input, { actor: asUser(uid), orgId: targetOrgId, idempotencyKey: randomUUID() });
    const query = <O>(uid: string, q: string, input: unknown = {}, targetOrgId = orgId) =>
      rt.query<O>(q, input, { actor: asUser(uid), orgId: targetOrgId });

    const now = new Date();
    const DAY_MS = 86_400_000;
    const relativeVnDate = (deltaDays: number) => vietnamToday(new Date(now.getTime() + deltaDays * DAY_MS));
    const pastDueDate = relativeVnDate(-12);
    const futureDueA = relativeVnDate(30);
    const futureDueC = relativeVnDate(35);
    const futureDueD = relativeVnDate(45);

    // Org-visible project owned by projectOwnerMember (VND):
    //   1) Milestone A: all tasks done (status still 'open', billing_status 'none') -> pendingAcceptance (20,000,000 VND)
    //   2) Milestone B: partially_collected (billed 25M, collected 10M -> 15M outstanding) & billing_due_on in the past -> billingOverdue
    const { projectId: orgProjId } = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'Public SME Retainer',
      visibility: 'org',
      ownerUserId: projectOwnerMember,
      billingMode: 'retainer',
    });
    await exec(owner, 'projects.retainer.update_config', {
      projectId: orgProjId,
      cadence: 'monthly',
      hoursCap: '20',
      feeAmount: '15000000',
      feeCurrency: 'VND',
      autoRollover: true,
      nextCycleOn: '2026-08-01',
      renewalOn: futureDueA,
    });
    

    const msA = await exec<ProjectMilestoneMutateResult>(owner, 'projects.milestone.create', {
      projectId: orgProjId,
      name: 'Phase 1 All Tasks Done',
      billableAmount: '20000000',
      billingCurrency: 'VND',
      billingDueOn: futureDueA,
    });
    const taskA = await exec<{ taskId: string }>(owner, 'projects.task.create', {
      projectId: orgProjId,
      title: 'Deliver Design Pack',
      assigneePositionId: null,
      status: 'done',
    });
    await exec(owner, 'projects.task.set_metadata', {
      projectId: orgProjId,
      taskId: taskA.taskId,
      milestoneId: msA.milestone.id,
    });

    // Log time on task A to trigger burn
    await exec(owner, 'projects.time.log', {
      projectId: orgProjId,
      taskId: taskA.taskId,
      durationMinutes: 1300, // > 20 hours (1200 mins) -> over_100
      startedAt: '2026-07-15T09:00:00.000+07:00',
    });

    const msB = await exec<ProjectMilestoneMutateResult>(owner, 'projects.milestone.create', {
      projectId: orgProjId,
      name: 'Phase 2 Overdue Collection',
      billableAmount: '25000000',
      billingCurrency: 'VND',
      billingDueOn: pastDueDate,
    });
    await exec<ProjectMilestoneMutateResult>(owner, 'projects.milestone.update_billing', {
      projectId: orgProjId,
      milestoneId: msB.milestone.id,
      billingStatus: 'partially_collected',
      invoiceRef: 'HD-2026-009',
      billedAmount: '25000000',
      collectedAmount: '10000000',
    });

    // Private project visible ONLY to owner (USD):
    //   3) Milestone C: completed -> ready_for_acceptance (1,500.50 USD) AND accepted > 7 days stale test on Milestone D (2,000 USD)
    const { projectId: secretProjId } = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'Secret Offshore Contract',
      visibility: 'private',
      memberUserIds: [owner],
      billingMode: 'retainer',
    });
    await exec(owner, 'projects.retainer.update_config', {
      projectId: secretProjId,
      cadence: 'monthly',
      hoursCap: '10',
      feeAmount: '1500.5',
      feeCurrency: 'USD',
      autoRollover: true,
      nextCycleOn: '2026-08-01',
      renewalOn: futureDueA,
    });

    const taskC = await exec<{ taskId: string }>(owner, 'projects.task.create', {
      projectId: secretProjId,
      title: 'Secret Task',
      assigneePositionId: null,
      status: 'done',
    });
    
    // Log time on task C to trigger warning (80% of 10h = 480 mins)
    await exec(owner, 'projects.time.log', {
      projectId: secretProjId,
      taskId: taskC.taskId,
      durationMinutes: 500,
      startedAt: '2026-07-15T08:00:00.000+07:00',
    });

    const msC = await exec<ProjectMilestoneMutateResult>(owner, 'projects.milestone.create', {
      projectId: secretProjId,
      name: 'Secret USD Milestone Completed',
      billableAmount: '1500.5',
      billingCurrency: 'USD',
      billingDueOn: futureDueC,
    });
    await exec<ProjectMilestoneMutateResult>(owner, 'projects.milestone.update', {
      projectId: secretProjId,
      milestoneId: msC.milestone.id,
      status: 'completed',
    });

    const msD = await exec<ProjectMilestoneMutateResult>(owner, 'projects.milestone.create', {
      projectId: secretProjId,
      name: 'Secret USD Accepted Stale',
      billableAmount: '2000',
      billingCurrency: 'USD',
      billingDueOn: futureDueD,
    });
    await exec<ProjectMilestoneMutateResult>(owner, 'projects.milestone.update_billing', {
      projectId: secretProjId,
      milestoneId: msD.milestone.id,
      billingStatus: 'accepted',
    });
    // Backdate accepted_at > 7 days in the past relative to DB clock so the 7-day stale unbilled rule triggers on any date.
    await adminPool.query(
      `UPDATE ludy_projects.project_milestone
          SET accepted_at = pg_catalog.now() - interval '12 days'
        WHERE org_id = $1 AND id = $2`,
      [orgId, msD.milestone.id],
    );

    const nowIso = now.toISOString();

    // 1. Layer 1: projects.today PII-free alerts, manager-only visibility, zero private-project oracle
    // Owner manages both VND (orgProjId) and USD (secretProjId) -> multi-currency: count=2 for both alerts, amount/currency omitted!
    const ownerToday = await query<TodayItem[]>(owner, 'projects.today', { now: nowIso });
    const ownerPending = ownerToday.find((item) => item.id === 'milestone-pending-acceptance');
    const ownerOverdue = ownerToday.find((item) => item.id === 'milestone-billing-overdue');
    expect(ownerPending).toEqual({
      kind: 'flag',
      app: 'projects',
      id: 'milestone-pending-acceptance',
      title: { key: 'projects.milestonePendingAcceptance', params: { count: 2 } },
      count: 2,
      severity: 'warn',
      href: '/projects?view=portfolio',
    });
    expect(ownerOverdue).toEqual({
      kind: 'flag',
      app: 'projects',
      id: 'milestone-billing-overdue',
      title: { key: 'projects.milestoneBillingOverdue', params: { count: 2 } },
      count: 2,
      severity: 'warn',
      href: '/projects?view=portfolio',
    });
    // Zero project or milestone names leaked anywhere in Today payload
    const ownerTodayJson = JSON.stringify(ownerToday);
    expect(ownerTodayJson).not.toContain('Public SME Retainer');
    expect(ownerTodayJson).not.toContain('Secret Offshore Contract');
    expect(ownerTodayJson).not.toContain('Phase 1 All Tasks Done');
    expect(ownerTodayJson).not.toContain('Secret USD Milestone Completed');

    // Project owner member manages ONLY orgProjId (single currency VND) -> sees count=1 with exact VND totals, ZERO oracle for secretProjId!
    const pmToday = await query<TodayItem[]>(projectOwnerMember, 'projects.today', { now: nowIso });
    expect(pmToday.find((item) => item.id === 'milestone-pending-acceptance')).toEqual({
      kind: 'flag',
      app: 'projects',
      id: 'milestone-pending-acceptance',
      title: { key: 'projects.milestonePendingAcceptance', params: { count: 1 } },
      count: 1,
      severity: 'warn',
      amount: '20000000.00',
      currency: 'VND',
      href: '/projects?view=portfolio',
    });
    expect(pmToday.find((item) => item.id === 'milestone-billing-overdue')).toEqual({
      kind: 'flag',
      app: 'projects',
      id: 'milestone-billing-overdue',
      title: { key: 'projects.milestoneBillingOverdue', params: { count: 1 } },
      count: 1,
      severity: 'warn',
      amount: '15000000.00',
      currency: 'VND',
      href: '/projects?view=portfolio',
    });

    // Ordinary member (manages no projects) and viewer receive ZERO retainer-advisor Today alerts!
    const memberToday = await query<TodayItem[]>(ordinaryMember, 'projects.today', { now: nowIso });
    expect(memberToday.some((item) => item.id.startsWith('milestone-'))).toBe(false);
    const viewerToday = await query<TodayItem[]>(viewer, 'projects.today', { now: nowIso });
    expect(viewerToday).toEqual([]);

    // 2. Layer 2: Portfolio overview manager-only milestoneBillingSummary + per-currency activeRetainerProjects
    const ownerPortfolio = await query<ProjectPortfolioOverviewResult>(owner, 'projects.portfolio.overview', {});
    expect(ownerPortfolio.cashLoopByCurrency?.map((b) => b.currency)).toEqual(['VND', 'USD']);
    const vndBucket = (ownerPortfolio.cashLoopByCurrency ?? []).find((b) => b.currency === 'VND');
    const usdBucket = (ownerPortfolio.cashLoopByCurrency ?? []).find((b) => b.currency === 'USD');
    expect(vndBucket).toBeDefined();
    expect(usdBucket).toBeDefined();
    expect(vndBucket?.plannedBillableAmount).toBe('45000000.0000');
    expect(vndBucket?.billedAmount).toBe('25000000.0000');
    expect(vndBucket?.collectedAmount).toBe('10000000.0000');
    expect(vndBucket?.cashGapAmount).toBe('15000000.0000');
    expect(usdBucket?.plannedBillableAmount).toBe('3500.5000');
    expect(usdBucket?.pendingAcceptanceAmount).toBe('1500.5000');
    expect(usdBucket?.acceptedUnbilledAmount).toBe('2000.0000');
    expect(ownerPortfolio.projects.find((p) => p.id === orgProjId)?.milestoneBillingSummary?.hasBillableMilestones).toBe(
      true,
    );

    // Ordinary member sees orgProjId in portfolio, but milestoneBillingSummary is strictly null and activeRetainerProjects is []!
    const memberPortfolio = await query<ProjectPortfolioOverviewResult>(
      ordinaryMember,
      'projects.portfolio.overview',
      {},
    );
    expect(memberPortfolio.cashLoopByCurrency).toEqual([]);
    const memberOrgProj = memberPortfolio.projects.find((p) => p.id === orgProjId);
    expect(memberOrgProj).toBeDefined();
    expect(memberOrgProj?.milestoneBillingSummary).toBeNull();
    expect(memberPortfolio.projects.some((p) => p.id === secretProjId)).toBe(false);

    // 3. Layer 3: projects.retainer.advisor_inputs & prepareProjectRetainerAdvisor
    const ownerInputs = await query<ProjectRetainerAdvisorInputs>(owner, 'projects.retainer.advisor_inputs', {});
    expect(ownerInputs.aiAllowed).toBe(true);
    expect(ownerInputs.includesPrivateProjects).toBe(false);
    expect(ownerInputs.counts.activeRetainerProjects).toBe(2);
    expect(ownerInputs.counts.flaggedProjects).toBe(2);
    expect(ownerInputs.counts.overCapCount).toBe(1);
    expect(ownerInputs.counts.warningCapCount).toBe(1);
    expect(ownerInputs.counts.renewalDueCount).toBe(2);
    expect(ownerInputs.projects.map((p) => p.feeCurrency)).toEqual(['VND', 'USD']);

    // Project owner member sees ONLY orgProjId (VND), zero secret USD project leakage!
    const pmInputs = await query<ProjectRetainerAdvisorInputs>(projectOwnerMember, 'projects.retainer.advisor_inputs', {});
    expect(pmInputs.counts.activeRetainerProjects).toBe(1);
    expect(pmInputs.projects.map((p) => p.feeCurrency)).toEqual(['VND']);
    expect(pmInputs.includesPrivateProjects).toBe(false);
    expect(JSON.stringify(pmInputs)).not.toContain('Secret Offshore Contract');

    // Ordinary non-managing member sees ZERO billable milestones/projects
    const memberInputs = await query<ProjectRetainerAdvisorInputs>(ordinaryMember, 'projects.retainer.advisor_inputs', {});
    expect(memberInputs.counts.activeRetainerProjects).toBe(0);
    expect(memberInputs.projects).toEqual([]);
    expect(memberInputs.projects).toEqual([]);

    // Viewer denied AI spend: aiAllowed=false, zero AI calls, zero financial data leaked
    const viewerInputs = await query<ProjectRetainerAdvisorInputs>(viewer, 'projects.retainer.advisor_inputs', {});
    expect(viewerInputs.aiAllowed).toBe(false);
    expect(viewerInputs.projects).toEqual([]);
    expect(viewerInputs.projects).toEqual([]);
    let viewerAiCalls = 0;
    const viewerRes = await prepareProjectRetainerAdvisor(
      projectRetainerAdvisorAi(
        {
          projectRetainerAdvisor: async () => {
            viewerAiCalls += 1;
            throw new Error('viewer must never trigger AI');
          },
        },
        new DraftBudget(),
      ),
      orgId,
      viewer,
      viewerInputs,
      'vi',
    );
    expect(viewerAiCalls).toBe(0);
    expect(viewerRes.aiState).toBe('forbidden');
    expect(viewerRes.source).toBe('deterministic');
    expect(viewerRes.tainted).toBe(false);
    expect(JSON.stringify(viewerRes)).not.toContain('Public SME Retainer');

    // AI-off deterministic brief
    const offRes = await prepareProjectRetainerAdvisor(
      projectRetainerAdvisorAi(null, new DraftBudget()),
      orgId,
      owner,
      ownerInputs,
      'vi',
    );
    expect(zProjectRetainerAdvisorResult.parse(offRes).aiState).toBe('off');
    expect(offRes.source).toBe('deterministic');
    expect(offRes.tainted).toBe(false);
    expect(offRes.markdown).toContain('VND');
    expect(offRes.markdown).toContain('USD');
    expect(offRes.markdown).not.toContain('\u2014');

    // AI-on metered path via InboxReader + withAiScope under 'projects.retainer_advisor' (zero PII in meter)
    const meteredFeatures: string[] = [];
    const meter: AiMeter = {
      admit: async () => {},
      record: async (entry) => {
        meteredFeatures.push(entry.feature);
        expect(JSON.stringify(entry)).not.toContain('Public SME Retainer');
        expect(JSON.stringify(entry)).not.toContain('Secret Offshore Contract');
      },
    };
    const fakeInboxReader = new InboxReader(
      { baseURL: 'http://localhost:0', apiKey: 'test', model: 'test-model' },
      {
        projectRetainerAdvisor: async () =>
          metered('projects.retainer_advisor', async () => ({
            output: {
              bullets: [
                'Có 2 trên 2 dự án cần rà soát dòng tiền với 2 cột mốc chờ nghiệm thu và 1 cột mốc quá hạn.',
                'Tiền tệ VND có khoảng hở 15.000.000 VND tại dự án Public SME Retainer cần theo dõi thu tiền.',
                'Tiền tệ USD có cột mốc Secret USD Accepted Stale trị giá 2.000 USD đã nghiệm thu trên 7 ngày chưa xuất hóa đơn.',
              ],
            },
            usage: { inputTokens: 160, outputTokens: 80 },
          })),
      },
    );
    const aiRes = await prepareProjectRetainerAdvisor(
      projectRetainerAdvisorAi(
        { projectRetainerAdvisor: fakeInboxReader.projectRetainerAdvisor.bind(fakeInboxReader) },
        new DraftBudget(),
      ),
      orgId,
      owner,
      ownerInputs,
      'vi',
      { meter },
    );
    expect(meteredFeatures).toEqual(['projects.retainer_advisor']);
    expect(zProjectRetainerAdvisorResult.parse(aiRes).aiState).toBe('used');
    expect(aiRes.source).toBe('ai');
    expect(aiRes.tainted).toBe(true);

    // Budget exhaustion falls back deterministically with aiState='budget'
    const budgetMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('module', null);
      },
      record: async () => {},
    };
    const budgetRes = await prepareProjectRetainerAdvisor(
      projectRetainerAdvisorAi(
        { projectRetainerAdvisor: fakeInboxReader.projectRetainerAdvisor.bind(fakeInboxReader) },
        new DraftBudget(),
      ),
      orgId,
      owner,
      ownerInputs,
      'vi',
      { meter: budgetMeter },
    );
    expect(budgetRes.aiState).toBe('budget');
    expect(budgetRes.source).toBe('deterministic');
    expect(budgetRes.tainted).toBe(false);

    // Cross-org isolation: otherOrgOwner sees zero projects or milestones from orgId
    const otherOrgInputs = await query<ProjectRetainerAdvisorInputs>(
      otherOrgOwner,
      'projects.retainer.advisor_inputs',
      {},
      otherOrgId,
    );
    expect(otherOrgInputs.counts.activeRetainerProjects).toBe(0);
    expect(otherOrgInputs.projects).toEqual([]);
    expect(JSON.stringify(otherOrgInputs)).not.toContain('Public SME Retainer');
    expect(JSON.stringify(otherOrgInputs)).not.toContain('Secret Offshore Contract');
  });
});
