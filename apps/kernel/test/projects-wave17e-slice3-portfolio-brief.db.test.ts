// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration tests for Wave 17E Slice 3 (Refs #8341):
// projects.portfolio.executive_brief_inputs & prepareProjectPortfolioExecutiveBrief.
// Verifies #2604 private-project RLS exclusion, viewer denial of AI spend (aiState: 'forbidden'),
// AI-off deterministic 5-bullet fallback, AI-on metered path with withAiScope, budget exhaustion,
// cross-org isolation, and zero PII in metering/audit calls.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  InboxReader,
  metered,
  withAiScope,
  type AiMeter,
} from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { zProjectPortfolioExecutiveBriefResult } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  projectsCommands,
  projectsQueries,
  type ProjectPortfolioExecutiveBriefInputs,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  prepareProjectPortfolioExecutiveBrief,
  projectPortfolioBriefAi,
} from '../src/project-portfolio-brief-ai.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Wave 17E Slice 3: @Vy Monday Portfolio Executive Brief PG17 integration (Refs #8341)', () => {
  const dbName = `ludy_test_proj_brief_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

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

  async function person(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@proj-brief.test`;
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

  const execMfa = <T>(orgId: string, userId: string, command: string, input: unknown) =>
    rt.execute<T>(command, input, { actor: asMfa(userId), orgId, idempotencyKey: randomUUID() });

  const query = <T>(orgId: string, userId: string, name: string, input: unknown) =>
    rt.query<T>(name, input, { actor: asUser(userId), orgId });

  async function createAssignedSeat(
    orgId: string,
    ownerId: string,
    holderUserId: string,
    title: string,
  ): Promise<string> {
    const { positionId } = await execMfa<{ positionId: string }>(orgId, ownerId, 'kernel.position.create', {
      title,
      module: 'kernel',
      roleKey: 'kernel.delivery',
    });
    await execMfa(orgId, ownerId, 'kernel.position.assign', {
      id: positionId,
      holder: { type: 'user', userId: holderUserId },
    });
    return positionId;
  }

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
  }, 180_000);

  afterAll(async () => {
    if (pool) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces #2604 private-project RLS, viewer AI denial, AI-off fallback, AI-on metered path, budget exhaustion, and cross-org isolation', async () => {
    const owner = await person('owner');
    const invitedMember = await person('invited');
    const outsiderMember = await person('outsider');
    const viewer = await person('viewer');
    const otherOrgOwner = await person('other-org');

    const org1 = await createOrg(rt, asUser(owner.userId), 'Brief Org 1');
    const org2 = await createOrg(rt, asUser(otherOrgOwner.userId), 'Brief Org 2');

    await inviteAndJoin(org1.orgId, owner.userId, invitedMember, 'member');
    await inviteAndJoin(org1.orgId, owner.userId, outsiderMember, 'member');
    await inviteAndJoin(org1.orgId, owner.userId, viewer, 'viewer');

    const ownerSeatId = await createAssignedSeat(org1.orgId, owner.userId, owner.userId, 'Ops Lead');

    // Org-visible at-risk project with overdue task & slipping milestone
    const { projectId: publicProjId } = await exec<{ projectId: string }>(
      org1.orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'Triển khai ERP SME',
        visibility: 'org',
        startOn: '2026-01-01',
        targetOn: '2026-12-31',
        healthStatus: 'at_risk',
      },
    );

    await exec(org1.orgId, owner.userId, 'projects.milestone.create', {
      projectId: publicProjId,
      name: 'Chốt dữ liệu tồn kho',
      targetOn: '2025-01-15',
    });

    await exec(org1.orgId, owner.userId, 'projects.task.create', {
      projectId: publicProjId,
      title: 'Đối soát tồn kho đầu kỳ',
      due: '2025-01-10T09:00:00.000Z',
      assigneePositionId: ownerSeatId,
    });

    // Private project (#2604): visible ONLY to owner + invitedMember, NEVER to outsiderMember or viewer
    const secretProjectName = 'Thương vụ M&A Tuyệt Mật 888';
    const { projectId: privateProjId } = await exec<{ projectId: string }>(
      org1.orgId,
      owner.userId,
      'projects.project.create',
      {
        name: secretProjectName,
        visibility: 'private',
        memberUserIds: [invitedMember.userId],
        healthStatus: 'off_track',
      },
    );

    await exec(org1.orgId, owner.userId, 'projects.milestone.create', {
      projectId: privateProjId,
      name: 'Ký NDA mật',
      targetOn: '2025-02-01',
    });

    // 1. #2604 Private-project RLS verification
    const ownerInputs = await query<ProjectPortfolioExecutiveBriefInputs>(
      org1.orgId,
      owner.userId,
      'projects.portfolio.executive_brief_inputs',
      {},
    );
    expect(ownerInputs.counts.totalProjects).toBe(2);
    expect(ownerInputs.counts.offTrackCount).toBe(1);
    expect(ownerInputs.counts.atRiskCount).toBe(1);
    expect(ownerInputs.counts.slippingMilestoneCount).toBe(2);
    expect(ownerInputs.attentionProjects.map((p) => p.projectId)).toContain(privateProjId);
    expect(ownerInputs.overloadedMembers.length).toBeGreaterThanOrEqual(1);
    expect(ownerInputs.includesPrivateProjects).toBe(true);
    expect(ownerInputs.aiAllowed).toBe(true);

    const invitedInputs = await query<ProjectPortfolioExecutiveBriefInputs>(
      org1.orgId,
      invitedMember.userId,
      'projects.portfolio.executive_brief_inputs',
      {},
    );
    expect(invitedInputs.counts.totalProjects).toBe(2);
    expect(invitedInputs.includesPrivateProjects).toBe(true);
    expect(invitedInputs.attentionProjects.map((p) => p.projectId)).toContain(privateProjId);

    const outsiderInputs = await query<ProjectPortfolioExecutiveBriefInputs>(
      org1.orgId,
      outsiderMember.userId,
      'projects.portfolio.executive_brief_inputs',
      {},
    );
    expect(outsiderInputs.counts.totalProjects).toBe(1);
    expect(outsiderInputs.counts.offTrackCount).toBe(0);
    expect(outsiderInputs.counts.slippingMilestoneCount).toBe(1);
    expect(outsiderInputs.includesPrivateProjects).toBe(false);
    expect(outsiderInputs.attentionProjects.map((p) => p.projectId)).toEqual([publicProjId]);
    expect(JSON.stringify(outsiderInputs)).not.toContain(secretProjectName);
    expect(JSON.stringify(outsiderInputs)).not.toContain('Ký NDA mật');

    // 2. Viewer is denied AI spend (aiAllowed: false -> aiState: 'forbidden', tainted: false, 0 AI calls)
    const viewerInputs = await query<ProjectPortfolioExecutiveBriefInputs>(
      org1.orgId,
      viewer.userId,
      'projects.portfolio.executive_brief_inputs',
      {},
    );
    expect(viewerInputs.aiAllowed).toBe(false);
    expect(viewerInputs.canWrite).toBe(false);
    expect(viewerInputs.counts.totalProjects).toBe(1);
    expect(JSON.stringify(viewerInputs)).not.toContain(secretProjectName);

    let viewerModelCalls = 0;
    const viewerResult = await prepareProjectPortfolioExecutiveBrief(
      projectPortfolioBriefAi(
        {
          projectPortfolioExecutiveBrief: async () => {
            viewerModelCalls += 1;
            throw new Error('should never be called for viewer');
          },
        },
        new DraftBudget(),
      ),
      org1.orgId,
      viewer.userId,
      viewerInputs,
      'vi',
    );
    expect(viewerModelCalls).toBe(0);
    expect(viewerResult.aiState).toBe('forbidden');
    expect(viewerResult.includesPrivateProjects).toBe(false);
    expect(viewerResult.source).toBe('deterministic');
    expect(viewerResult.tainted).toBe(false);
    expect(viewerResult.bullets).toHaveLength(5);
    expect(viewerResult.markdown).not.toContain(secretProjectName);
    expect(() => zProjectPortfolioExecutiveBriefResult.parse(viewerResult)).not.toThrow();

    // 3. AI-off deterministic 5-bullet fallback
    const offResult = await prepareProjectPortfolioExecutiveBrief(
      projectPortfolioBriefAi(null, new DraftBudget()),
      org1.orgId,
      owner.userId,
      ownerInputs,
      'vi',
    );
    expect(offResult.aiState).toBe('off');
    expect(offResult.includesPrivateProjects).toBe(true);
    expect(offResult.source).toBe('deterministic');
    expect(offResult.tainted).toBe(false);
    expect(offResult.bullets).toHaveLength(5);
    expect(offResult.markdown).toContain('Triển khai ERP SME');
    expect(() => zProjectPortfolioExecutiveBriefResult.parse(offResult)).not.toThrow();

    // 4. AI-on metered path via InboxReader (using baseURL!) + withAiScope, zero PII in meter calls
    const meterEvents: Array<{ kind: 'admit' | 'record'; feature: string; orgId: string }> = [];
    const mockMeter: AiMeter = {
      admit: async (ctx) => {
        meterEvents.push({ kind: 'admit', feature: ctx.feature, orgId: ctx.orgId });
      },
      record: async (ctx) => {
        meterEvents.push({ kind: 'record', feature: ctx.feature, orgId: ctx.orgId });
      },
    };

    const happyReader = new InboxReader(
      { baseURL: 'http://localhost', apiKey: 'test-key', model: 'test-model' },
      {
        projectPortfolioExecutiveBrief: async () =>
          metered('projects.weekly_status', async () => ({
            output: {
              bullets: [
                `Danh mục hiện có ${outsiderInputs.counts.totalProjects} dự án trong phạm vi, với ${outsiderInputs.counts.atRiskCount} dự án có rủi ro.`,
                `Toàn danh mục ghi nhận ${outsiderInputs.counts.totalOverdueTasks} việc quá hạn và ${outsiderInputs.counts.slippingMilestoneCount} cột mốc trễ hạn.`,
                'Dự án Triển khai ERP SME cần rà soát cột mốc Chốt dữ liệu tồn kho và xử lý 1 việc quá hạn.',
                'Ngân sách chưa ghi nhận cảnh báo vượt ngưỡng trên danh mục hiện tại.',
                'Trọng tâm thứ Hai là giải quyết việc quá hạn đang tập trung ở Person owner.',
              ],
            },
            usage: { inputTokens: 110, outputTokens: 85 },
          })),
      },
    );

    const aiResult = await withAiScope({ orgId: org1.orgId, meter: mockMeter }, () =>
      prepareProjectPortfolioExecutiveBrief(
        projectPortfolioBriefAi(happyReader, new DraftBudget()),
        org1.orgId,
        outsiderMember.userId,
        outsiderInputs,
        'vi',
      ),
    );
    expect(aiResult.aiState).toBe('used');
    expect(aiResult.source).toBe('ai');
    expect(aiResult.tainted).toBe(true);
    expect(aiResult.bullets).toHaveLength(5);
    expect(meterEvents).toEqual([
      { kind: 'admit', feature: 'projects.weekly_status', orgId: org1.orgId },
      { kind: 'record', feature: 'projects.weekly_status', orgId: org1.orgId },
    ]);
    expect(JSON.stringify(meterEvents)).not.toContain('Triển khai ERP SME');
    expect(JSON.stringify(meterEvents)).not.toContain(secretProjectName);
    expect(() => zProjectPortfolioExecutiveBriefResult.parse(aiResult)).not.toThrow();

    // 5. Budget exhaustion degrades cleanly to deterministic fallback and refunds DraftBudget ticket
    const budgetMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('module', null);
      },
      record: async () => {},
    };
    const tightBudget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    const budgetResult = await prepareProjectPortfolioExecutiveBrief(
      projectPortfolioBriefAi(happyReader, tightBudget),
      org1.orgId,
      outsiderMember.userId,
      outsiderInputs,
      'vi',
      { meter: budgetMeter },
    );
    expect(budgetResult.aiState).toBe('budget');
    expect(budgetResult.source).toBe('deterministic');
    expect(budgetResult.tainted).toBe(false);
    expect(budgetResult.bullets).toHaveLength(5);

    // Ticket refunded on budget fallback so next call succeeds
    const recovered = await prepareProjectPortfolioExecutiveBrief(
      projectPortfolioBriefAi(happyReader, tightBudget),
      org1.orgId,
      outsiderMember.userId,
      outsiderInputs,
      'vi',
      { meter: mockMeter },
    );
    expect(recovered.aiState).toBe('used');

    // 6. Cross-org isolation: org 2 owner sees 0 projects from org 1
    const org2Inputs = await query<ProjectPortfolioExecutiveBriefInputs>(
      org2.orgId,
      otherOrgOwner.userId,
      'projects.portfolio.executive_brief_inputs',
      {},
    );
    expect(org2Inputs.counts.totalProjects).toBe(0);
    expect(org2Inputs.attentionProjects).toEqual([]);
    expect(org2Inputs.overloadedMembers).toEqual([]);
    expect(JSON.stringify(org2Inputs)).not.toContain('Triển khai ERP SME');
    expect(JSON.stringify(org2Inputs)).not.toContain(secretProjectName);
  });
});
