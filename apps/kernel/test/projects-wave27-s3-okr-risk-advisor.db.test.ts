// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration tests for Wave 27 Slice 3 (#9638, Refs #9635):
//   - Layer 1: projects.today emits PII-free okr-slip:<objectiveId> alerts strictly for caller-visible
//     slipping projects (zero private-project existence oracle #2604/#4449), viewer gets [], HR-OFF silences cleanly.
//   - Layer 2: projects.portfolio.executive_brief_inputs populates atRiskOkrs strictly under caller RLS.
//   - Layer 3: projects.okr.risk_brief_inputs & prepareProjectOkrRiskBrief:
//     * Viewer denied AI spend (aiState: 'forbidden', zero AI calls, zero HR OKR leakage)
//     * AI-off deterministic VI/EN risk brief with exact decimal.js delivery-vs-KR gap
//     * AI-on metered path via withAiScope under feature 'projects.okr_delivery_brief' (zero PII in meter)
//     * AiBudgetExhaustedError fallback -> aiState: 'budget'
//     * Cross-org isolation and HR-OFF graceful behavior (hrAvailable: false, aiState: 'hr_off').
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
  zProjectOkrRiskBriefResult,
  type HrDepartmentWritten,
  type HrOkrKeyResultMutationResult,
  type HrOkrObjectiveMutationResult,
  type HrWritten,
  type TodayItem,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey } from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import {
  projectsCommands,
  projectsQueries,
  type ProjectOkrRiskBriefInputs,
  type ProjectPortfolioExecutiveBriefInputs,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  prepareProjectOkrRiskBrief,
  projectOkrRiskBriefAi,
} from '../src/project-okr-risk-brief-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Projects Wave 27 Slice 3: Slipping-OKR Today Alerts & @Vy Company OKR Delivery Risk Advisor (#9638)', () => {
  const dbName = `ludy_test_w27_s3_okr_risk_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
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
      commands: [...kernelCommands, ...hrCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries, ...projectsQueries],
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

  it('enforces PII-free Today alerts, zero private-project oracle, viewer AI denial, metered Vy brief, cross-org isolation, and HR-OFF fallback', async () => {
    const db = createDb(appPool);
    const tag = randomUUID().slice(0, 8);
    const owner = await upsertIdentity(db, { issuer: 'w27s3', subject: `owner-${tag}`, email: `owner-${tag}@w27s3.test`, name: 'Owner' });
    const outsiderMember = await upsertIdentity(db, { issuer: 'w27s3', subject: `outsider-${tag}`, email: `outsider-${tag}@w27s3.test`, name: 'Outsider Member' });
    const memberOwner = await upsertIdentity(db, { issuer: 'w27s3', subject: `member-${tag}`, email: `member-${tag}@w27s3.test`, name: 'Project Owner Member' });
    const viewer = await upsertIdentity(db, { issuer: 'w27s3', subject: `viewer-${tag}`, email: `viewer-${tag}@w27s3.test`, name: 'Viewer' });
    const otherOrgOwner = await upsertIdentity(db, { issuer: 'w27s3', subject: `other-${tag}`, email: `other-${tag}@w27s3.test`, name: 'Other Org Owner' });

    const { orgId } = await createOrg(rt, asUser(owner), `W27 S3 Org ${tag}`);
    const { orgId: otherOrgId } = await createOrg(rt, asUser(otherOrgOwner), `W27 S3 Other ${tag}`);

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, outsiderMember, memberOwner, viewer],
    );

    type TestActor = ReturnType<typeof asUser> | ReturnType<typeof asMfa>;
    const exec = <O>(uid: string, cmd: string, input: unknown, actor: TestActor = asUser(uid), targetOrgId = orgId) =>
      rt.execute<O>(cmd, input, { actor, orgId: targetOrgId, idempotencyKey: randomUUID() });
    const query = <O>(uid: string, q: string, input: unknown = {}, targetOrgId = orgId) =>
      rt.query<O>(q, input, { actor: asUser(uid), orgId: targetOrgId });

    // Link member users to HR employees so ludy_hr.okr_objective RLS permits viewing active Company OKRs
    // while project visibility RLS still hides private projects they are not members of.
    const { departmentId: deptEng } = await exec<HrDepartmentWritten>(owner, 'hr.department.add', {
      name: 'Engineering',
      payFunction: 'production',
    });
    const outsiderEmp = await exec<HrWritten>(
      owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Outsider Employee',
        departmentId: deptEng,
        employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '20000000' },
      },
      asMfa(owner),
    );
    await exec<HrWritten>(
      owner,
      'hr.payroll.employee.link_member',
      { employeeId: outsiderEmp.employeeId as string, userId: outsiderMember },
      asMfa(owner),
    );
    const memberOwnerEmp = await exec<HrWritten>(
      owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Project Owner Employee',
        departmentId: deptEng,
        employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '20000000' },
      },
      asMfa(owner),
    );
    await exec<HrWritten>(
      owner,
      'hr.payroll.employee.link_member',
      { employeeId: memberOwnerEmp.employeeId as string, userId: memberOwner },
      asMfa(owner),
    );

    // Create two Company OKRs: one with both org + private slipping projects, one with ONLY a private slipping project
    const { objectiveId: sharedObjId } = await exec<HrOkrObjectiveMutationResult>(owner, 'hr.okr.objective.create', {
      quarter: '2026-Q3',
      scope: 'company',
      title: 'Scale Vietnam SME Onboarding',
      activate: true,
    });
    await exec<HrOkrKeyResultMutationResult>(owner, 'hr.okr.kr.add', {
      objectiveId: sharedObjId,
      title: 'Reach 80% rollout readiness',
      metricType: 'percent',
      targetValue: '100',
      currentValue: '75',
      unit: '%',
    });

    const { objectiveId: privateOnlyObjId } = await exec<HrOkrObjectiveMutationResult>(owner, 'hr.okr.objective.create', {
      quarter: '2026-Q3',
      scope: 'company',
      title: 'Confidential Enterprise Launch',
      activate: true,
    });
    await exec<HrOkrKeyResultMutationResult>(owner, 'hr.okr.kr.add', {
      objectiveId: privateOnlyObjId,
      title: 'Close confidential launch',
      metricType: 'percent',
      targetValue: '100',
      currentValue: '60',
      unit: '%',
    });

    // Org-visible slipping project owned by memberOwner linked to sharedObjId (50% done, 1 overdue task, 1 late milestone)
    const { projectId: orgProjId } = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'Public SME Portal Launch',
      visibility: 'org',
      healthStatus: 'at_risk',
      ownerUserId: memberOwner,
      hrOkrObjectiveId: sharedObjId,
    });
    await exec(owner, 'projects.task.create', {
      projectId: orgProjId,
      title: 'Completed Setup Task',
      assigneePositionId: null,
      status: 'done',
    });
    await exec(owner, 'projects.task.create', {
      projectId: orgProjId,
      title: 'Overdue Integration Task',
      assigneePositionId: null,
      status: 'todo',
      due: '2025-01-10T02:00:00.000Z',
    });
    await exec(owner, 'projects.milestone.create', {
      projectId: orgProjId,
      name: 'Past Due UAT Gate',
      targetOn: '2025-01-15',
    });

    // Private slipping project visible ONLY to owner (NOT outsiderAdmin, NOT memberOwner) linked to sharedObjId
    const { projectId: secretSharedProjId } = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'Secret Partner Migration',
      visibility: 'private',
      memberUserIds: [owner],
      healthStatus: 'off_track',
      hrOkrObjectiveId: sharedObjId,
    });
    await exec(owner, 'projects.task.create', {
      projectId: secretSharedProjId,
      title: 'Secret Overdue Task',
      assigneePositionId: null,
      status: 'todo',
      due: '2025-01-11T02:00:00.000Z',
    });

    // Private slipping project visible ONLY to owner linked to privateOnlyObjId
    await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'Top Secret Acquisition Workstream',
      visibility: 'private',
      memberUserIds: [owner],
      healthStatus: 'off_track',
      hrOkrObjectiveId: privateOnlyObjId,
    });

    // 1. Layer 1: projects.today PII-free alerts + zero private-project existence oracle (#2604, #4449)
    const nowIso = '2026-07-13T10:00:00+07:00';
    const ownerToday = await query<TodayItem[]>(owner, 'projects.today', { now: nowIso });
    const ownerSharedFlag = ownerToday.find((item) => item.id === `okr-slip:${sharedObjId}`);
    const ownerPrivateOnlyFlag = ownerToday.find((item) => item.id === `okr-slip:${privateOnlyObjId}`);
    expect(ownerSharedFlag).toEqual({
      kind: 'flag',
      app: 'projects',
      id: `okr-slip:${sharedObjId}`,
      title: { key: 'projects.okrSlippingProjects', params: { count: 2 } },
      count: 2,
      severity: 'warn',
      href: `/projects?view=portfolio&okr=${sharedObjId}`,
    });
    expect(ownerPrivateOnlyFlag).toEqual({
      kind: 'flag',
      app: 'projects',
      id: `okr-slip:${privateOnlyObjId}`,
      title: { key: 'projects.okrSlippingProjects', params: { count: 1 } },
      count: 1,
      severity: 'warn',
      href: `/projects?view=portfolio&okr=${privateOnlyObjId}`,
    });
    // Zero OKR or project titles anywhere in TodayItem payload
    const serializedOwnerToday = JSON.stringify(ownerToday);
    expect(serializedOwnerToday).not.toContain('Scale Vietnam SME Onboarding');
    expect(serializedOwnerToday).not.toContain('Secret Partner Migration');
    expect(serializedOwnerToday).not.toContain('Top Secret Acquisition Workstream');

    // Non-member (not a member of either private project and owns no project): zero OKR alerts and zero private-project oracle!
    const outsiderToday = await query<TodayItem[]>(outsiderMember, 'projects.today', { now: nowIso });
    expect(outsiderToday.find((item) => item.id === `okr-slip:${sharedObjId}`)).toBeUndefined();
    expect(outsiderToday.find((item) => item.id === `okr-slip:${privateOnlyObjId}`)).toBeUndefined();

    // Project-owner member (not a member of either private project): sees count=1 on sharedObjId (the org project they own), ZERO alert on privateOnlyObjId!
    const memberToday = await query<TodayItem[]>(memberOwner, 'projects.today', { now: nowIso });
    expect(memberToday.find((item) => item.id === `okr-slip:${sharedObjId}`)).toMatchObject({
      id: `okr-slip:${sharedObjId}`,
      title: { key: 'projects.okrSlippingProjects', params: { count: 1 } },
      count: 1,
      severity: 'warn',
    });
    expect(memberToday.find((item) => item.id === `okr-slip:${privateOnlyObjId}`)).toBeUndefined();

    // Viewer gets empty Today list
    const viewerToday = await query<TodayItem[]>(viewer, 'projects.today', { now: nowIso });
    expect(viewerToday).toEqual([]);

    // 2. Layer 2: Portfolio executive brief inputs include atRiskOkrs under strict caller RLS
    const ownerPortfolioInputs = await query<ProjectPortfolioExecutiveBriefInputs>(
      owner,
      'projects.portfolio.executive_brief_inputs',
      {},
    );
    expect(ownerPortfolioInputs.atRiskOkrs?.map((o) => o.objectiveId).sort()).toEqual(
      [sharedObjId, privateOnlyObjId].sort(),
    );
    expect(ownerPortfolioInputs.atRiskOkrs?.find((o) => o.objectiveId === sharedObjId)?.slippingProjectCount).toBe(2);

    const outsiderPortfolioInputs = await query<ProjectPortfolioExecutiveBriefInputs>(
      outsiderMember,
      'projects.portfolio.executive_brief_inputs',
      {},
    );
    expect(outsiderPortfolioInputs.atRiskOkrs?.map((o) => o.objectiveId)).toEqual([sharedObjId]);
    expect(outsiderPortfolioInputs.atRiskOkrs?.[0]?.slippingProjectCount).toBe(1);

    // 3. Layer 3: projects.okr.risk_brief_inputs + prepareProjectOkrRiskBrief
    const ownerRiskInputs = await query<ProjectOkrRiskBriefInputs>(
      owner,
      'projects.okr.risk_brief_inputs',
      { quarter: '2026-Q3' },
    );
    expect(ownerRiskInputs.hrAvailable).toBe(true);
    expect(ownerRiskInputs.aiAllowed).toBe(true);
    expect(ownerRiskInputs.counts.totalObjectives).toBe(2);
    expect(ownerRiskInputs.counts.atRiskObjectives).toBe(2);
    expect(ownerRiskInputs.counts.slippingProjects).toBe(3);
    expect(ownerRiskInputs.includesPrivateProjects).toBe(true);

    const sharedOkrOwner = ownerRiskInputs.atRiskOkrs.find((o) => o.objectiveId === sharedObjId)!;
    // orgProjId=50%, secretSharedProjId=0% -> avgDeliveryPct=25%, krProgressPct='75' -> gap='50', lagging=true
    expect(sharedOkrOwner.avgDeliveryPct).toBe(25);
    expect(sharedOkrOwner.krProgressPct).toBe('75');
    expect(sharedOkrOwner.progressGapPct).toBe('50');
    expect(sharedOkrOwner.deliveryLaggingBehindKr).toBe(true);

    // Outsider member (not a member of either private project) sees ONLY orgProjId on sharedObjId (50% delivery vs 75% KR -> gap='25'), NEVER privateOnlyObjId or private projects!
    const outsiderRiskInputs = await query<ProjectOkrRiskBriefInputs>(
      outsiderMember,
      'projects.okr.risk_brief_inputs',
      { quarter: '2026-Q3' },
    );
    expect(outsiderRiskInputs.atRiskOkrs.map((o) => o.objectiveId)).toEqual([sharedObjId]);
    expect(outsiderRiskInputs.atRiskOkrs[0]!.slippingProjectCount).toBe(1);
    expect(outsiderRiskInputs.atRiskOkrs[0]!.avgDeliveryPct).toBe(50);
    expect(outsiderRiskInputs.atRiskOkrs[0]!.progressGapPct).toBe('25');
    expect(outsiderRiskInputs.includesPrivateProjects).toBe(false);
    expect(JSON.stringify(outsiderRiskInputs)).not.toContain('Secret Partner Migration');
    expect(JSON.stringify(outsiderRiskInputs)).not.toContain('Top Secret Acquisition Workstream');

    // AI-off deterministic brief
    const offRes = await prepareProjectOkrRiskBrief(
      projectOkrRiskBriefAi(null, new DraftBudget()),
      orgId,
      owner,
      ownerRiskInputs,
      'vi',
    );
    expect(zProjectOkrRiskBriefResult.parse(offRes).aiState).toBe('off');
    expect(offRes.source).toBe('deterministic');
    expect(offRes.tainted).toBe(false);
    expect(offRes.markdown).toContain('Scale Vietnam SME Onboarding');
    expect(offRes.markdown).not.toContain('\u2014');

    // Viewer denied AI spend: aiState='forbidden', zero AI calls, zero HR OKR titles leaked!
    const viewerRiskInputs = await query<ProjectOkrRiskBriefInputs>(
      viewer,
      'projects.okr.risk_brief_inputs',
      { quarter: '2026-Q3' },
    );
    expect(viewerRiskInputs.aiAllowed).toBe(false);
    expect(viewerRiskInputs.atRiskOkrs).toEqual([]);
    let viewerAiCalls = 0;
    const viewerRes = await prepareProjectOkrRiskBrief(
      projectOkrRiskBriefAi(
        {
          projectOkrRiskBrief: async () => {
            viewerAiCalls += 1;
            throw new Error('viewer must never trigger AI');
          },
        },
        new DraftBudget(),
      ),
      orgId,
      viewer,
      viewerRiskInputs,
      'vi',
    );
    expect(viewerAiCalls).toBe(0);
    expect(viewerRes.aiState).toBe('forbidden');
    expect(viewerRes.source).toBe('deterministic');
    expect(viewerRes.tainted).toBe(false);
    expect(JSON.stringify(viewerRes)).not.toContain('Scale Vietnam SME Onboarding');

    // AI-on metered path via InboxReader + withAiScope under 'projects.okr_delivery_brief' (zero PII in meter)
    const meteredFeatures: string[] = [];
    const meter: AiMeter = {
      admit: async () => {},
      record: async (entry) => {
        meteredFeatures.push(entry.feature);
        expect(JSON.stringify(entry)).not.toContain('Scale Vietnam SME Onboarding');
        expect(JSON.stringify(entry)).not.toContain('Secret Partner Migration');
      },
    };
    const fakeInboxReader = new InboxReader(
      { baseURL: 'http://localhost:0', apiKey: 'test', model: 'test-model' },
      {
        projectOkrRiskBrief: async () =>
          metered('projects.okr_delivery_brief', async () => ({
            output: {
              bullets: [
                'Quý 2026-Q3 có 2 trên 2 mục tiêu công ty bị ảnh hưởng bởi 3 dự án chậm với 2 việc quá hạn và 1 mốc trễ.',
                'Mục tiêu Scale Vietnam SME Onboarding đang đạt tiến độ dự án 25% so với mức KR 75% và cần rà soát dự án Public SME Portal Launch.',
              ],
            },
            usage: { inputTokens: 150, outputTokens: 70 },
          })),
      },
    );
    const aiRes = await prepareProjectOkrRiskBrief(
      projectOkrRiskBriefAi(
        { projectOkrRiskBrief: fakeInboxReader.projectOkrRiskBrief.bind(fakeInboxReader) },
        new DraftBudget(),
      ),
      orgId,
      owner,
      ownerRiskInputs,
      'vi',
      { meter },
    );
    expect(meteredFeatures).toEqual(['projects.okr_delivery_brief']);
    expect(zProjectOkrRiskBriefResult.parse(aiRes).aiState).toBe('used');
    expect(aiRes.source).toBe('ai');
    expect(aiRes.tainted).toBe(true);

    // Budget exhaustion falls back deterministically with aiState='budget'
    const budgetMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('module', null);
      },
      record: async () => {},
    };
    const budgetRes = await prepareProjectOkrRiskBrief(
      projectOkrRiskBriefAi(
        { projectOkrRiskBrief: fakeInboxReader.projectOkrRiskBrief.bind(fakeInboxReader) },
        new DraftBudget(),
      ),
      orgId,
      owner,
      ownerRiskInputs,
      'vi',
      { meter: budgetMeter },
    );
    expect(budgetRes.aiState).toBe('budget');
    expect(budgetRes.source).toBe('deterministic');
    expect(budgetRes.tainted).toBe(false);

    // Cross-org isolation: otherOrgOwner sees zero OKRs or projects from orgId
    const otherOrgInputs = await query<ProjectOkrRiskBriefInputs>(
      otherOrgOwner,
      'projects.okr.risk_brief_inputs',
      { quarter: '2026-Q3' },
      otherOrgId,
    );
    expect(otherOrgInputs.counts.totalObjectives).toBe(0);
    expect(otherOrgInputs.atRiskOkrs).toEqual([]);
    expect(JSON.stringify(otherOrgInputs)).not.toContain('Scale Vietnam SME Onboarding');

    // HR-OFF graceful behavior: projects.today emits no OKR alerts & projects.okrRiskBrief degrades cleanly to hr_off
    await exec(owner, 'kernel.org.set_app', { module: 'hr', enabled: false }, asMfa(owner));
    const hrOffToday = await query<TodayItem[]>(owner, 'projects.today', { now: nowIso });
    expect(hrOffToday.some((item) => item.id.startsWith('okr-slip:'))).toBe(false);

    const hrOffInputs = await query<ProjectOkrRiskBriefInputs>(
      owner,
      'projects.okr.risk_brief_inputs',
      { quarter: '2026-Q3' },
    );
    expect(hrOffInputs.hrAvailable).toBe(false);
    expect(hrOffInputs.atRiskOkrs).toEqual([]);
    const hrOffRes = await prepareProjectOkrRiskBrief(
      projectOkrRiskBriefAi(
        { projectOkrRiskBrief: fakeInboxReader.projectOkrRiskBrief.bind(fakeInboxReader) },
        new DraftBudget(),
      ),
      orgId,
      owner,
      hrOffInputs,
      'vi',
      { meter },
    );
    expect(hrOffRes.hrAvailable).toBe(false);
    expect(hrOffRes.aiState).toBe('hr_off');
    expect(hrOffRes.source).toBe('deterministic');
  });
});
