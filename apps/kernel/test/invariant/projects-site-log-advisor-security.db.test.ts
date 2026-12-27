// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security invariants for Wave 39B Slice 3 (#12367):
// Metered @Vy Weekly Field Progress Report & Blocker Escalation Advisor.
// Covers:
//   - RBAC & caller-RLS: viewer rejected 403 on projects.site_log.advisor_source and
//     projects.site_log.apply_proposal; owner/admin/member allowed read-only advisor_source
//     on org projects (including archived projects).
//   - Private-project non-member isolation: member not assigned to private project gets 404
//     on both advisor_source and apply_proposal.
//   - Cross-org tenant isolation: outsider in another org gets 404 on advisor_source and
//     apply_proposal; cross-org and cross-project siteLogIds are rejected 404
//     PROJECT_SITE_LOG_NOT_FOUND with zero orphan tasks created.
//   - Archived project write refusal: advisor_source remains read-only for owner/admin/member
//     (403 for viewer), while apply_proposal fails 409 PROJECT_ARCHIVED with zero task creation.
//   - Tainted task & no-auto-publish invariant: apply_proposal creates task with tainted=true
//     and never mutates or publishes draft/internal site logs.
//   - AI safety & metering boundary: records under 'projects.site_log_advisor', propagates
//     AiMeterMissingError (fail-closed), rejects AI clientUpdateDraft leaking internal blockers,
//     safetyNotes, or internal openTasks titles with fallbackReason='refused', and performs
//     strict ZERO DB writes on advisor reads.
// Part of the invariant suite: keep self-contained (import only workspace packages, app code
// under test, and ./fixtures/*).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AiMeterMissingError,
  InboxReader,
  metered,
  type AiMeter,
} from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  ProjectSiteLogApplyProposalResult,
  ProjectSiteLogMutateResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  projectsCommands,
  projectsQueries,
  type ProjectSiteLogAdvisorSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import {
  prepareProjectSiteLogAdvisor,
  projectSiteLogAdvisorAi,
} from '../../src/project-site-log-advisor-ai.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function vietnamTodayIso(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

suite('invariant (#12367): Wave 39B S3 site log advisor RBAC, RLS, tenancy, archival, and AI safety', () => {
  const dbName = `ludy_inv_w39b_s3_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function person(tag: string, displayName?: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@example.com`;
    const userId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email,
      name: displayName ?? `Person ${tag}`,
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
    pool = createPool({ connectionString: appUrl.toString(), max: 6 });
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
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  it('enforces RBAC, private-project and cross-org isolation, archived write refusal, tainted tasks, fail-closed AI metering/isolation, and zero DB writes on advisor reads', async () => {
    const owner = await person('owner', 'Tran OwnerSecret');
    const admin = await person('admin', 'Le AdminSecret');
    const member = await person('member', 'Pham MemberSecret');
    const viewer = await person('viewer', 'Vo ViewerSecret');
    const outsider = await person('outsider', 'Outsider User');

    const { orgId } = await createOrg(rt, asUser(owner.userId), 'Site Log Inv Org A');
    const { orgId: otherOrgId } = await createOrg(rt, asUser(outsider.userId), 'Site Log Inv Org B');
    await inviteAndJoin(orgId, owner.userId, admin, 'admin');
    await inviteAndJoin(orgId, owner.userId, member, 'member');
    await inviteAndJoin(orgId, owner.userId, viewer, 'viewer');

    const proj = await exec<{ projectId: string }>(orgId, owner.userId, 'projects.project.create', {
      name: 'Cong trinh A',
      visibility: 'org',
    });
    const secondProj = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'Cong trinh B',
        visibility: 'org',
      },
    );
    const privateProj = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'Cong trinh mat noi bo',
        visibility: 'private',
      },
    );
    const otherOrgProj = await exec<{ projectId: string }>(
      otherOrgId,
      outsider.userId,
      'projects.project.create',
      {
        name: 'Cong trinh Org B',
        visibility: 'org',
      },
    );

    const today = vietnamTodayIso();
    const day1 = shiftIsoDate(today, -1);

    const log1 = await exec<ProjectSiteLogMutateResult>(
      orgId,
      owner.userId,
      'projects.site_log.create',
      {
        projectId: proj.projectId,
        logDate: day1,
        title: 'Lap ong gio tang 2',
        summary: 'Hoan thanh 80% tuyen ong gio chinh tang 2.',
        weather: 'stormy',
        crewCount: 12,
        workCompleted: 'Lap dat ong gio hanh lang tang 2.',
        blockers: 'INTERNAL_BLOCKER_SECRET_GACH_LAT cham giao tu kho phu',
        safetyNotes: 'INTERNAL_SAFETY_SECRET_GIAN_GIAO lan can gian giao ban cong bi long',
        status: 'published',
        portalVisible: true,
      },
    );
    const draftLog = await exec<ProjectSiteLogMutateResult>(
      orgId,
      member.userId,
      'projects.site_log.create',
      {
        projectId: proj.projectId,
        logDate: shiftIsoDate(today, -2),
        title: 'Nhat ky nhap noi bo',
        summary: 'Khao sat vet nut ham B2.',
        weather: 'cloudy',
        crewCount: 6,
        workCompleted: 'Khoanh vung khao sat ham B2.',
        status: 'draft',
        portalVisible: false,
      },
    );
    // Open internal task whose title must never leak into AI clientUpdateDraft
    await exec(orgId, owner.userId, 'projects.task.create', {
      projectId: proj.projectId,
      title: 'INTERNAL_TASK_SECRET_PHAT_NHA_THAU_PHU dam phan phat cham tien do',
      assigneePositionId: null,
      priority: 'high',
    });

    const otherProjLog = await exec<ProjectSiteLogMutateResult>(
      orgId,
      owner.userId,
      'projects.site_log.create',
      {
        projectId: secondProj.projectId,
        logDate: day1,
        title: 'Nhat ky du an B',
        weather: 'sunny',
        crewCount: 5,
      },
    );
    const otherOrgLog = await exec<ProjectSiteLogMutateResult>(
      otherOrgId,
      outsider.userId,
      'projects.site_log.create',
      {
        projectId: otherOrgProj.projectId,
        logDate: day1,
        title: 'Nhat ky Org B',
        weather: 'sunny',
        crewCount: 4,
      },
    );
    const privateLog = await exec<ProjectSiteLogMutateResult>(
      orgId,
      owner.userId,
      'projects.site_log.create',
      {
        projectId: privateProj.projectId,
        logDate: day1,
        title: 'Nhat ky du an mat',
        weather: 'sunny',
        crewCount: 3,
      },
    );

    const countRows = () =>
      withAdmin(async (c) => {
        const logs = await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_projects.project_site_log WHERE org_id = $1`,
          [orgId],
        );
        const tasks = await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_kernel.task WHERE org_id = $1`,
          [orgId],
        );
        const audit = await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_kernel.audit_event WHERE org_id = $1`,
          [orgId],
        );
        return {
          logs: Number(logs.rows[0]!.n),
          tasks: Number(tasks.rows[0]!.n),
          audit: Number(audit.rows[0]!.n),
        };
      });

    // 1. Viewer RBAC 403 on both read source and apply_proposal
    await expect(
      query(orgId, viewer.userId, 'projects.site_log.advisor_source', {
        projectId: proj.projectId,
        windowDays: 7,
      }),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      exec<ProjectSiteLogApplyProposalResult>(
        orgId,
        viewer.userId,
        'projects.site_log.apply_proposal',
        {
          projectId: proj.projectId,
          title: 'Viewer blocked',
          kind: 'blocker',
          priority: 'high',
          siteLogIds: [log1.siteLog.id],
        },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // 2. Private-project non-member 404 on both read source and apply_proposal
    await expect(
      query(orgId, member.userId, 'projects.site_log.advisor_source', {
        projectId: privateProj.projectId,
        windowDays: 7,
      }),
    ).rejects.toMatchObject({ status: 404 });

    await expect(
      exec<ProjectSiteLogApplyProposalResult>(
        orgId,
        member.userId,
        'projects.site_log.apply_proposal',
        {
          projectId: privateProj.projectId,
          title: 'Private non-member blocked',
          kind: 'blocker',
          priority: 'high',
          siteLogIds: [privateLog.siteLog.id],
        },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // 3. Cross-org outsider 404 on both read source and apply_proposal
    await expect(
      query(otherOrgId, outsider.userId, 'projects.site_log.advisor_source', {
        projectId: proj.projectId,
        windowDays: 7,
      }),
    ).rejects.toMatchObject({ status: 404 });

    await expect(
      exec<ProjectSiteLogApplyProposalResult>(
        otherOrgId,
        outsider.userId,
        'projects.site_log.apply_proposal',
        {
          projectId: proj.projectId,
          title: 'Cross-org outsider blocked',
          kind: 'blocker',
          priority: 'high',
          siteLogIds: [log1.siteLog.id],
        },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // 4. Cross-project and cross-org siteLogIds rejected 404 PROJECT_SITE_LOG_NOT_FOUND with zero orphan tasks
    const beforeBadApply = await countRows();
    await expect(
      exec<ProjectSiteLogApplyProposalResult>(
        orgId,
        owner.userId,
        'projects.site_log.apply_proposal',
        {
          projectId: proj.projectId,
          title: 'Cross-project log id blocked',
          kind: 'blocker',
          priority: 'high',
          siteLogIds: [log1.siteLog.id, otherProjLog.siteLog.id],
        },
      ),
    ).rejects.toMatchObject({ status: 404, code: 'PROJECT_SITE_LOG_NOT_FOUND' });

    await expect(
      exec<ProjectSiteLogApplyProposalResult>(
        orgId,
        owner.userId,
        'projects.site_log.apply_proposal',
        {
          projectId: proj.projectId,
          title: 'Cross-org log id blocked',
          kind: 'blocker',
          priority: 'high',
          siteLogIds: [log1.siteLog.id, otherOrgLog.siteLog.id],
        },
      ),
    ).rejects.toMatchObject({ status: 404, code: 'PROJECT_SITE_LOG_NOT_FOUND' });

    expect((await countRows()).tasks).toBe(beforeBadApply.tasks);

    // 5. AI metering, fail-closed AiMeterMissingError, client-draft isolation, and ZERO DB writes on advisor read
    const source = await query<ProjectSiteLogAdvisorSource>(
      orgId,
      owner.userId,
      'projects.site_log.advisor_source',
      { projectId: proj.projectId, windowDays: 7, locale: 'vi' },
    );
    const countsBeforeAdvisor = await countRows();

    let recordedFeature: string | null = null;
    const mockMeter: AiMeter = {
      admit: async () => undefined,
      record: async (entry) => {
        recordedFeature = entry.feature;
      },
    };

    const leakingTaskReader = new InboxReader(
      { baseURL: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'm', maxRetries: 0 },
      {
        projectSiteLogAdvisor: async (input) =>
          metered('projects.site_log_advisor', async () => ({
            output: {
              summary: 'Báo cáo tuần công trường.',
              highlights: ['Hoàn thành lắp ống gió tầng 2.'],
              workCompletedSummary: 'Lắp ống gió hành lang tầng 2.',
              weatherCrewImpact: '18 lượt công nhân.',
              photoEvidenceSummary: 'Chưa có ảnh mới.',
              clientUpdateDraft:
                'Cập nhật tiến độ công trường: hoàn thành ống gió tầng 2 và đang INTERNAL_TASK_SECRET_PHAT_NHA_THAU_PHU dam phan phat cham tien do.',
              taskProposals: [
                {
                  title: 'Kiểm tra an toàn giàn giáo',
                  description: 'Kiểm tra lan can giàn giáo.',
                  kind: 'safety' as const,
                  priority: 'high' as const,
                  siteLogIds: [log1.siteLog.id],
                  rationale: 'Ghi chú an toàn từ nhật ký.',
                },
                {
                  title: 'Xử lý chậm giao gạch lát',
                  description: 'Liên hệ kho phụ xử lý giao hàng.',
                  kind: 'blocker' as const,
                  priority: 'high' as const,
                  siteLogIds: [log1.siteLog.id],
                  rationale: 'Vướng mắc vật tư từ nhật ký.',
                },
              ],
              verifiedFlagCodes: [...input.verifiedFlagCodes],
            },
            usage: { inputTokens: 20, outputTokens: 20 },
          })),
      },
    );

    const leakedRes = await prepareProjectSiteLogAdvisor(
      projectSiteLogAdvisorAi(leakingTaskReader, new DraftBudget()),
      orgId,
      owner.userId,
      source,
      'vi',
      { meter: mockMeter },
    );
    expect(recordedFeature).toBe('projects.site_log_advisor');
    expect(leakedRes.mode).toBe('deterministic');
    expect(leakedRes.aiState).toBe('refused');
    expect(leakedRes.fallbackReason).toBe('refused');
    expect(leakedRes.clientUpdateDraft).not.toContain('INTERNAL_TASK_SECRET_PHAT_NHA_THAU_PHU');
    expect(leakedRes.clientUpdateDraft).not.toContain('INTERNAL_BLOCKER_SECRET_GACH_LAT');
    expect(leakedRes.clientUpdateDraft).not.toContain('INTERNAL_SAFETY_SECRET_GIAN_GIAO');

    // Missing meter MUST propagate AiMeterMissingError (fail-closed, never silent fallback)
    await expect(
      prepareProjectSiteLogAdvisor(
        projectSiteLogAdvisorAi(leakingTaskReader, new DraftBudget()),
        orgId,
        owner.userId,
        source,
        'vi',
      ),
    ).rejects.toThrow(AiMeterMissingError);

    // Strict ZERO DB writes during advisor calls
    expect(await countRows()).toEqual(countsBeforeAdvisor);

    // 6. apply_proposal enforces tainted=true and NEVER publishes draftLog
    const applied = await exec<ProjectSiteLogApplyProposalResult>(
      orgId,
      member.userId,
      'projects.site_log.apply_proposal',
      {
        projectId: proj.projectId,
        title: 'Xử lý điểm nghẽn từ @Vy',
        kind: 'blocker',
        priority: 'high',
        siteLogIds: [log1.siteLog.id, draftLog.siteLog.id],
      },
    );
    expect(applied.tainted).toBe(true);
    const dbCheck = await withAdmin(async (c) => {
      const taskRow = await c.query<{ tainted: boolean }>(
        `SELECT tainted FROM ludy_kernel.task WHERE org_id = $1 AND id = $2`,
        [orgId, applied.taskId],
      );
      const draftRow = await c.query<{ status: string; portal_visible: boolean }>(
        `SELECT status, portal_visible FROM ludy_projects.project_site_log WHERE org_id = $1 AND id = $2`,
        [orgId, draftLog.siteLog.id],
      );
      return { task: taskRow.rows[0], draft: draftRow.rows[0] };
    });
    expect(dbCheck.task?.tainted).toBe(true);
    expect(dbCheck.draft?.status).toBe('draft');
    expect(dbCheck.draft?.portal_visible).toBe(false);

    // 7. Archived project: read-only advisor_source allowed for owner/admin/member (403 for viewer),
    //    apply_proposal refused 409 PROJECT_ARCHIVED with zero task creation
    await exec(orgId, owner.userId, 'projects.project.archive', { projectId: proj.projectId });

    const [archivedOwner, archivedAdmin, archivedMember] = await Promise.all([
      query<ProjectSiteLogAdvisorSource>(orgId, owner.userId, 'projects.site_log.advisor_source', {
        projectId: proj.projectId,
        windowDays: 7,
      }),
      query<ProjectSiteLogAdvisorSource>(orgId, admin.userId, 'projects.site_log.advisor_source', {
        projectId: proj.projectId,
        windowDays: 7,
      }),
      query<ProjectSiteLogAdvisorSource>(orgId, member.userId, 'projects.site_log.advisor_source', {
        projectId: proj.projectId,
        windowDays: 7,
      }),
    ]);
    expect(archivedOwner.stats.logCount).toBe(2);
    expect(archivedAdmin.stats.logCount).toBe(2);
    expect(archivedMember.stats.logCount).toBe(2);

    await expect(
      query(orgId, viewer.userId, 'projects.site_log.advisor_source', {
        projectId: proj.projectId,
        windowDays: 7,
      }),
    ).rejects.toMatchObject({ status: 403 });

    const tasksBeforeArchivedApply = (await countRows()).tasks;
    await expect(
      exec<ProjectSiteLogApplyProposalResult>(
        orgId,
        owner.userId,
        'projects.site_log.apply_proposal',
        {
          projectId: proj.projectId,
          title: 'Archived project blocked',
          kind: 'follow_up',
          priority: 'medium',
          siteLogIds: [log1.siteLog.id],
        },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'PROJECT_ARCHIVED' });
    expect((await countRows()).tasks).toBe(tasksBeforeArchivedApply);
  }, 60_000);
});
