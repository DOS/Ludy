// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration tests for Wave 29D Slice 3 (#9793, Refs #9790):
//   - Layer 1: projects.today emits PII-free retainer-hours-cap-over, retainer-hours-cap-warning, and
//     retainer-renewal-due alerts strictly for managers on caller-visible projects (zero private-project
//     existence oracle #2604/#4449; ordinary non-managing member & viewer get zero retainer Today alerts).
//   - Layer 2: projects.portfolio.overview returns manager-only retainerSummary (null for non-managers).
//   - Layer 3: projects.retainer.advisor_inputs & prepareProjectRetainerAdvisor:
//     * Viewer denied AI spend (aiState: 'forbidden', zero AI calls, zero retainer data leaked)
//     * Ordinary non-managing member gets empty inputs (aiState: 'empty', zero AI calls)
//     * Project-owner member sees only their managed project (zero private-project leakage)
//     * AI-off deterministic VI/EN brief with exact per-project metrics & currency separation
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
  zProjectRetainerAdvisorResult,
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

function addIsoDays(isoDate: string, deltaDays: number): string {
  const parts = isoDate.split('-').map(Number);
  const d = new Date(Date.UTC(parts[0]!, parts[1]! - 1, parts[2]! + deltaDays));
  const y = String(d.getUTCFullYear()).padStart(4, '0');
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

suite('Projects Wave 29D Slice 3: Retainer Today Alerts, Portfolio Chips & @Vy Advisor (#9793)', () => {
  const dbName = `ludy_test_w29d_s3_retainer_advisor_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  it('enforces PII-free Today retainer alerts, manager-only redaction, zero private-project oracle, Portfolio retainerSummary, viewer AI denial, metered Vy brief, and cross-org isolation', async () => {
    const db = createDb(appPool);
    const tag = randomUUID().slice(0, 8);
    const owner = await upsertIdentity(db, {
      issuer: 'w29ds3',
      subject: `owner-${tag}`,
      email: `owner-${tag}@w29ds3.test`,
      name: 'Owner',
    });
    const ordinaryMember = await upsertIdentity(db, {
      issuer: 'w29ds3',
      subject: `member-${tag}`,
      email: `member-${tag}@w29ds3.test`,
      name: 'Ordinary Member',
    });
    const projectOwnerMember = await upsertIdentity(db, {
      issuer: 'w29ds3',
      subject: `pm-${tag}`,
      email: `pm-${tag}@w29ds3.test`,
      name: 'Project Owner Member',
    });
    const viewer = await upsertIdentity(db, {
      issuer: 'w29ds3',
      subject: `viewer-${tag}`,
      email: `viewer-${tag}@w29ds3.test`,
      name: 'Viewer',
    });
    const otherOrgOwner = await upsertIdentity(db, {
      issuer: 'w29ds3',
      subject: `other-${tag}`,
      email: `other-${tag}@w29ds3.test`,
      name: 'Other Org Owner',
    });

    const { orgId } = await createOrg(rt, asUser(owner), `W29D S3 Org ${tag}`);
    const { orgId: otherOrgId } = await createOrg(rt, asUser(otherOrgOwner), `W29D S3 Other ${tag}`);

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, ordinaryMember, projectOwnerMember, viewer],
    );

    const exec = <O>(uid: string, cmd: string, input: unknown, targetOrgId = orgId) =>
      rt.execute<O>(cmd, input, { actor: asUser(uid), orgId: targetOrgId, idempotencyKey: randomUUID() });
    const query = <O>(uid: string, q: string, input: unknown = {}, targetOrgId = orgId) =>
      rt.query<O>(q, input, { actor: asUser(uid), orgId: targetOrgId });

    const { rows: clockRows } = await adminPool.query<{ today_vn: string }>(
      `SELECT pg_catalog.to_char((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM-DD') AS today_vn`,
    );
    const todayVn = clockRows[0]!.today_vn;
    const renewalUrgentOn = addIsoDays(todayVn, 5);
    const renewalUpcomingOn = addIsoDays(todayVn, 20);
    const nowIso = `${todayVn}T12:00:00.000+07:00`;

    // 1) Org-visible retainer project owned by projectOwnerMember (VND):
    //    hoursCap = 20h, billable time logged = 22h (1320 mins) -> over_100 (110.0%), renewal in 5d -> urgent_7.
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
      renewalOn: renewalUrgentOn,
    });
    const taskA = await exec<{ taskId: string }>(owner, 'projects.task.create', {
      projectId: orgProjId,
      title: 'Deliver Retainer Sprint',
      assigneePositionId: null,
      status: 'done',
    });
    await exec(owner, 'projects.time.log', {
      projectId: orgProjId,
      taskId: taskA.taskId,
      durationMinutes: 1320, // 22.00h / 20.00h = 110.0% -> over_100
      billable: true,
      startedAt: `${todayVn}T09:00:00.000+07:00`,
    });

    // 2) Private retainer project visible ONLY to owner (USD):
    //    hoursCap = 10h, billable time logged = 8.5h (510 mins) -> warning_80 (85.0%), renewal in 20d -> upcoming_30.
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
      renewalOn: renewalUpcomingOn,
    });
    const taskC = await exec<{ taskId: string }>(owner, 'projects.task.create', {
      projectId: secretProjId,
      title: 'Secret Retainer Task',
      assigneePositionId: null,
      status: 'done',
    });
    await exec(owner, 'projects.time.log', {
      projectId: secretProjId,
      taskId: taskC.taskId,
      durationMinutes: 510, // 8.50h / 10.00h = 85.0% -> warning_80
      billable: true,
      startedAt: `${todayVn}T08:00:00.000+07:00`,
    });

    // Layer 1: projects.today PII-free retainer alerts, manager-only visibility, zero private-project oracle
    const ownerToday = await query<TodayItem[]>(owner, 'projects.today', { now: nowIso });
    expect(ownerToday.find((item) => item.id === 'retainer-hours-cap-over')).toEqual({
      kind: 'flag',
      app: 'projects',
      id: 'retainer-hours-cap-over',
      title: { key: 'projects.retainerHoursCapOver', params: { count: 1 } },
      count: 1,
      severity: 'block',
      href: '/projects?view=portfolio',
    });
    expect(ownerToday.find((item) => item.id === 'retainer-hours-cap-warning')).toEqual({
      kind: 'flag',
      app: 'projects',
      id: 'retainer-hours-cap-warning',
      title: { key: 'projects.retainerHoursCapWarning', params: { count: 1 } },
      count: 1,
      severity: 'warn',
      href: '/projects?view=portfolio',
    });
    expect(ownerToday.find((item) => item.id === 'retainer-renewal-due')).toEqual({
      kind: 'flag',
      app: 'projects',
      id: 'retainer-renewal-due',
      title: { key: 'projects.retainerRenewalDue', params: { count: 2 } },
      count: 2,
      severity: 'warn',
      href: '/projects?view=portfolio',
    });
    const ownerTodayJson = JSON.stringify(ownerToday);
    expect(ownerTodayJson).not.toContain('Public SME Retainer');
    expect(ownerTodayJson).not.toContain('Secret Offshore Contract');

    // Project owner member manages ONLY orgProjId -> sees over_100=1 & renewal=1, ZERO warning_80 oracle for secretProjId!
    const pmToday = await query<TodayItem[]>(projectOwnerMember, 'projects.today', { now: nowIso });
    expect(pmToday.find((item) => item.id === 'retainer-hours-cap-over')).toEqual({
      kind: 'flag',
      app: 'projects',
      id: 'retainer-hours-cap-over',
      title: { key: 'projects.retainerHoursCapOver', params: { count: 1 } },
      count: 1,
      severity: 'block',
      href: '/projects?view=portfolio',
    });
    expect(pmToday.find((item) => item.id === 'retainer-hours-cap-warning')).toBeUndefined();
    expect(pmToday.find((item) => item.id === 'retainer-renewal-due')).toEqual({
      kind: 'flag',
      app: 'projects',
      id: 'retainer-renewal-due',
      title: { key: 'projects.retainerRenewalDue', params: { count: 1 } },
      count: 1,
      severity: 'warn',
      href: '/projects?view=portfolio',
    });
    expect(JSON.stringify(pmToday)).not.toContain('Secret Offshore Contract');

    // Ordinary non-managing member and viewer receive ZERO retainer Today alerts
    const memberToday = await query<TodayItem[]>(ordinaryMember, 'projects.today', { now: nowIso });
    expect(memberToday.some((item) => item.id.startsWith('retainer-'))).toBe(false);
    const viewerToday = await query<TodayItem[]>(viewer, 'projects.today', { now: nowIso });
    expect(viewerToday).toEqual([]);

    // Layer 2: projects.portfolio.overview manager-only retainerSummary
    const ownerPortfolio = await query<ProjectPortfolioOverviewResult>(owner, 'projects.portfolio.overview', {});
    const ownerOrgProj = ownerPortfolio.projects.find((p) => p.id === orgProjId);
    const ownerSecretProj = ownerPortfolio.projects.find((p) => p.id === secretProjId);
    expect(ownerOrgProj?.retainerSummary).toMatchObject({
      cadence: 'monthly',
      burnStatus: 'over_100',
      burnPct: '110.0',
      usedBillableHours: '22.00',
      effectiveCapHours: '20.00',
      overageHours: '2.00',
      feeAmount: '15000000.0000',
      feeCurrency: 'VND',
      renewalStatus: 'urgent_7',
    });
    expect(ownerSecretProj?.retainerSummary).toMatchObject({
      cadence: 'monthly',
      burnStatus: 'warning_80',
      burnPct: '85.0',
      usedBillableHours: '8.50',
      effectiveCapHours: '10.00',
      overageHours: '0.00',
      feeAmount: '1500.5000',
      feeCurrency: 'USD',
      renewalStatus: 'upcoming_30',
    });

    // Ordinary member sees orgProjId in portfolio, but retainerSummary is strictly null and secretProjId is hidden
    const memberPortfolio = await query<ProjectPortfolioOverviewResult>(
      ordinaryMember,
      'projects.portfolio.overview',
      {},
    );
    const memberOrgProj = memberPortfolio.projects.find((p) => p.id === orgProjId);
    expect(memberOrgProj).toBeDefined();
    expect(memberOrgProj?.retainerSummary).toBeNull();
    expect(memberPortfolio.projects.some((p) => p.id === secretProjId)).toBe(false);

    // Layer 3: projects.retainer.advisor_inputs & prepareProjectRetainerAdvisor
    const ownerInputs = await query<ProjectRetainerAdvisorInputs>(owner, 'projects.retainer.advisor_inputs', {});
    expect(ownerInputs.aiAllowed).toBe(true);
    expect(ownerInputs.includesPrivateProjects).toBe(true);
    expect(ownerInputs.counts.activeRetainerProjects).toBe(2);
    expect(ownerInputs.counts.flaggedProjects).toBe(2);
    expect(ownerInputs.counts.overCapCount).toBe(1);
    expect(ownerInputs.counts.warningCapCount).toBe(1);
    expect(ownerInputs.counts.renewalDueCount).toBe(2);
    expect(ownerInputs.projects.map((p) => p.feeCurrency)).toEqual(['VND', 'USD']);

    // Project owner member sees ONLY orgProjId (VND), zero secret USD project leakage
    const pmInputs = await query<ProjectRetainerAdvisorInputs>(
      projectOwnerMember,
      'projects.retainer.advisor_inputs',
      {},
    );
    expect(pmInputs.counts.activeRetainerProjects).toBe(1);
    expect(pmInputs.projects.map((p) => p.feeCurrency)).toEqual(['VND']);
    expect(pmInputs.includesPrivateProjects).toBe(false);
    expect(JSON.stringify(pmInputs)).not.toContain('Secret Offshore Contract');

    // Ordinary non-managing member gets empty retainer inputs and triggers zero AI calls
    const memberInputs = await query<ProjectRetainerAdvisorInputs>(
      ordinaryMember,
      'projects.retainer.advisor_inputs',
      {},
    );
    expect(memberInputs.counts.activeRetainerProjects).toBe(0);
    expect(memberInputs.projects).toEqual([]);
    let memberAiCalls = 0;
    const memberRes = await prepareProjectRetainerAdvisor(
      projectRetainerAdvisorAi(
        {
          projectRetainerAdvisor: async () => {
            memberAiCalls += 1;
            throw new Error('non-managing member with empty inputs must not trigger AI');
          },
        },
        new DraftBudget(),
      ),
      orgId,
      ordinaryMember,
      memberInputs,
      'vi',
    );
    expect(memberAiCalls).toBe(0);
    expect(memberRes.aiState).toBe('empty');
    expect(memberRes.source).toBe('deterministic');

    // Viewer denied AI spend: aiAllowed=false, zero AI calls, zero retainer data leaked
    const viewerInputs = await query<ProjectRetainerAdvisorInputs>(viewer, 'projects.retainer.advisor_inputs', {});
    expect(viewerInputs.aiAllowed).toBe(false);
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
                'Có 2 trên 2 dự án gói định kỳ cần rà soát với 1 gói vượt 100% hạn mức giờ, 1 gói chạm 80% hạn mức giờ và 2 gói sắp đến hạn gia hạn.',
                'Dự án Public SME Retainer đã dùng 22 giờ trên hạn mức 20 giờ với phí 15.000.000 VND và sắp gia hạn trong 7 ngày.',
                'Dự án Secret Offshore Contract đã dùng 8,5 giờ trên hạn mức 10 giờ với phí 1.500,5 USD và sắp gia hạn trong 30 ngày.',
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

    // Cross-org isolation: otherOrgOwner sees zero projects from orgId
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
