// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 DB tests for #8758: Forward-migration versioned v2 public projections
// for intake forms and client portals rollback compatibility (ADR-0001, ADR-0053, ADR-0062).
// Verifies:
//   - Legacy project_intake_form_view(text) and projectIntakeViewLegacyV1 strictly omit customQuestions
//     and pass a strict v1 Zod schema without customQuestions.
//   - Legacy portal_link_view(text), portal_link_open(text, text), and portalViewLegacyV1 strictly omit
//     top-level milestones, per-task milestoneId and latestVerdict, and embedded intakeForm.customQuestions,
//     passing a strict v1 Zod schema.
//   - Current project_intake_form_view_v2(text), portal_link_view_v2(text), portal_link_open_v2(text, text),
//     projectIntakeView, and portalView return full customQuestions, milestones[], milestoneId, and latestVerdict.
//   - Both v1 and v2 enforce org_app_on('projects'), active creator (disabled_at IS NULL), billing entitlement,
//     and ludy_app-only EXECUTE grants.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  type ProjectIntakeFormCreateResult,
  type ProjectMilestone,
  type ProjectPortalLinkMutateResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { projectIntakeView, projectIntakeViewLegacyV1 } from '../src/projects-intake-link.ts';
import { portalFeedbackSubmit, portalView, portalViewLegacyV1 } from '../src/projects-portal.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

// Strict pre-Wave-19A v1 schemas (rejecting customQuestions, milestones, milestoneId, latestVerdict).
const zStrictV1IntakePublicView = z.strictObject({
  title: z.string(),
  description: z.string().nullable(),
  projectName: z.string(),
  org: z.string(),
  allowedFields: z.strictObject({
    description: z.boolean(),
    priority: z.boolean(),
    submitterName: z.boolean(),
    submitterContact: z.boolean(),
  }),
  expiresAt: z.string().nullable(),
});

const zStrictV1PortalTask = z.strictObject({
  id: z.string(),
  title: z.string(),
  summary: z.string().nullable(),
  status: z.string(),
  due: z.string().nullable(),
  customFields: z.array(z.unknown()).optional(),
});

const zStrictV1PortalEmbeddedIntake = z.strictObject({
  title: z.string(),
  description: z.string().nullable(),
  allowedFields: z.strictObject({
    description: z.boolean(),
    priority: z.boolean(),
    submitterName: z.boolean(),
    submitterContact: z.boolean(),
  }),
});

const zStrictV1PortalPublicViewOpen = z.strictObject({
  requiresEmailOtp: z.literal(false),
  org: z.string(),
  brand: z.null(),
  portalLabel: z.string(),
  expiresAt: z.string(),
  showDueDate: z.boolean(),
  allowClientFeedback: z.boolean(),
  tasks: z.array(zStrictV1PortalTask),
  updates: z.array(z.unknown()),
  feedback: z.array(z.unknown()),
  deliverables: z.array(z.unknown()),
  intakeForm: zStrictV1PortalEmbeddedIntake.nullable(),
  esignAcceptance: z.unknown().nullable(),
});

suite('Projects #8758: Versioned v2 public projections & strict v1 rollback compatibility', () => {
  const dbName = `ludy_test_proj_8758_v2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let appPool: pg.Pool;
  let db: ReturnType<typeof createDb>;
  let runtime: Runtime;
  let unentitledRuntime: Runtime;

  let orgId = '';
  let projectId = '';
  let ownerId = '';
  let memberId = '';

  const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  const exec = <O = unknown>(userId: string, name: string, input: unknown, idemp = true) =>
    runtime.execute<O>(
      name,
      input,
      idemp ? { actor: asUser(userId), orgId, idempotencyKey: randomUUID() } : { actor: asUser(userId), orgId },
    );

  async function sqlAdmin<R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    params: unknown[] = [],
  ): Promise<pg.QueryResult<R>> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await c.query<R>(text, params);
    } finally {
      await c.end();
    }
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
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    pools.push(appPool);

    db = createDb(appPool);
    runtime = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      entitlements: async () => ['projects'],
    }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
    unentitledRuntime = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      entitlements: async () => [],
    }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });

    ownerId = await upsertIdentity(db, {
      issuer: 'test',
      subject: `sub-owner-${randomUUID()}`,
      email: 'owner@proj8758.test',
      name: 'Owner 8758',
    });
    memberId = await upsertIdentity(db, {
      issuer: 'test',
      subject: `sub-member-${randomUUID()}`,
      email: 'member@proj8758.test',
      name: 'Member 8758',
    });

    const org = await createOrg(runtime, asUser(ownerId), 'Studio Rollback 8758', randomUUID());
    orgId = org.orgId;
    await exec(ownerId, 'kernel.org.set_app', { module: 'projects', enabled: true });
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
      [orgId, memberId],
    );

    const createdProj = await exec<{ projectId: string }>(ownerId, 'projects.project.create', {
      name: 'Delivery Rollback 8758',
      visibility: 'org',
    });
    projectId = createdProj.projectId;
  }, 120_000);

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('serves strict v1 projections without Wave 19A keys and full v2 projections with customQuestions, milestones, milestoneId, and latestVerdict', async () => {
    const intakeCreated = await exec<ProjectIntakeFormCreateResult>(
      memberId,
      'projects.intake_form.create',
      {
        projectId,
        title: 'Biểu mẫu tiếp nhận 8758',
        description: 'Mô tả biểu mẫu',
        customQuestions: [
          {
            key: 'brand_name',
            label: 'Tên thương hiệu',
            type: 'text',
            required: true,
          },
        ],
      },
      false,
    );
    const intakeToken = intakeCreated.token;
    const intakeTokenHash = sha256(intakeToken);

    const { milestone } = await exec<{ milestone: ProjectMilestone }>(ownerId, 'projects.milestone.create', {
      projectId,
      name: 'Mốc bàn giao 1',
      targetOn: '2027-02-01',
    });
    const task1 = await exec<{ taskId: string }>(ownerId, 'projects.task.create', {
      projectId,
      title: 'Hoàn thiện thiết kế',
      milestoneId: milestone.id,
      assigneePositionId: null,
    });
    await exec(ownerId, 'kernel.task.set_status', { id: task1.taskId, status: 'done' });

    const openPortalToken = randomBytes(32).toString('base64url');
    const openPortalTokenHash = sha256(openPortalToken);
    const openLink = await exec<ProjectPortalLinkMutateResult>(memberId, 'projects.portal.link.create', {
      projectId,
      label: 'Cổng mở 8758',
      allowClientFeedback: true,
      showDueDate: true,
      tokenHash: openPortalTokenHash,
    });
    const openPortalTask = await exec<{ portalTask: { id: string } }>(memberId, 'projects.portal.task.add', {
      portalLinkId: openLink.link.id,
      taskId: task1.taskId,
      clientTitle: 'Thiết kế trang chủ',
    });

    const otpEmail = 'client@proj8758.test';
    const otpEmailHash = sha256(otpEmail);
    const otpPortalToken = randomBytes(32).toString('base64url');
    const otpPortalTokenHash = sha256(otpPortalToken);
    const otpLink = await exec<ProjectPortalLinkMutateResult>(memberId, 'projects.portal.link.create', {
      projectId,
      label: 'Cổng OTP 8758',
      allowClientFeedback: true,
      showDueDate: true,
      allowedEmails: [otpEmail],
      tokenHash: otpPortalTokenHash,
    });
    const otpPortalTask = await exec<{ portalTask: { id: string } }>(memberId, 'projects.portal.task.add', {
      portalLinkId: otpLink.link.id,
      taskId: task1.taskId,
      clientTitle: 'Thiết kế trang chủ (OTP)',
    });

    const sessionKey = randomBytes(32);
    const fbRes = await portalFeedbackSubmit(
      runtime,
      {
        token: openPortalToken,
        portalTaskId: openPortalTask.portalTask.id,
        verdict: 'approved',
        authorName: 'Khách hàng 8758',
        body: 'Đã duyệt bản thiết kế',
      },
      undefined,
      sessionKey,
    );
    expect(fbRes.status).toBe('ok');

    // 1. Intake form: strict v1 omits customQuestions; v2 includes customQuestions.
    const rawIntakeV1 = await appPool.query<{ page: Record<string, unknown> }>(
      `SELECT page FROM ludy_projects.project_intake_form_view($1)`,
      [intakeTokenHash],
    );
    expect(rawIntakeV1.rows).toHaveLength(1);
    const rawIntakeV1Page = rawIntakeV1.rows[0]!.page;
    expect('customQuestions' in rawIntakeV1Page).toBe(false);
    expect(zStrictV1IntakePublicView.safeParse(rawIntakeV1Page).success).toBe(true);

    const helperIntakeV1 = await projectIntakeViewLegacyV1(runtime, { token: intakeToken });
    expect(helperIntakeV1).not.toBeNull();
    expect('customQuestions' in helperIntakeV1!).toBe(false);
    expect(zStrictV1IntakePublicView.safeParse(helperIntakeV1).success).toBe(true);

    const rawIntakeV2 = await appPool.query<{ page: Record<string, unknown> }>(
      `SELECT page FROM ludy_projects.project_intake_form_view_v2($1)`,
      [intakeTokenHash],
    );
    expect(rawIntakeV2.rows).toHaveLength(1);
    expect(rawIntakeV2.rows[0]!.page.customQuestions).toEqual([
      { key: 'brand_name', label: 'Tên thương hiệu', type: 'text', required: true },
    ]);

    const helperIntakeV2 = await projectIntakeView(runtime, { token: intakeToken });
    expect(helperIntakeV2?.customQuestions).toEqual([
      { key: 'brand_name', label: 'Tên thương hiệu', type: 'text', required: true },
    ]);

    // 2. Open portal link: strict v1 (portal_link_view + portal_link_open + portalViewLegacyV1)
    // omits top-level milestones, per-task milestoneId/latestVerdict, and intakeForm.customQuestions.
    for (const query of [
      appPool.query<{ page: Record<string, unknown> }>(
        `SELECT page FROM ludy_projects.portal_link_view($1)`,
        [openPortalTokenHash],
      ),
      appPool.query<{ page: Record<string, unknown> }>(
        `SELECT page FROM ludy_projects.portal_link_open($1, NULL::text)`,
        [openPortalTokenHash],
      ),
    ]) {
      const res = await query;
      expect(res.rows).toHaveLength(1);
      const page = res.rows[0]!.page;
      expect('milestones' in page).toBe(false);
      const tasks = page.tasks as Array<Record<string, unknown>>;
      expect(tasks).toHaveLength(1);
      expect('milestoneId' in tasks[0]!).toBe(false);
      expect('latestVerdict' in tasks[0]!).toBe(false);
      const embeddedIntake = page.intakeForm as Record<string, unknown>;
      expect(embeddedIntake).not.toBeNull();
      expect('customQuestions' in embeddedIntake).toBe(false);
      expect(zStrictV1PortalPublicViewOpen.safeParse(page).success).toBe(true);
    }

    const helperOpenPortalV1 = await portalViewLegacyV1(runtime, { token: openPortalToken });
    expect(helperOpenPortalV1).not.toBeNull();
    expect(helperOpenPortalV1?.requiresEmailOtp).toBe(false);
    if (helperOpenPortalV1 && !helperOpenPortalV1.requiresEmailOtp) {
      expect('milestones' in helperOpenPortalV1).toBe(false);
      expect('milestoneId' in helperOpenPortalV1.tasks[0]!).toBe(false);
      expect('latestVerdict' in helperOpenPortalV1.tasks[0]!).toBe(false);
      expect(helperOpenPortalV1.intakeForm).not.toBeNull();
      expect('customQuestions' in helperOpenPortalV1.intakeForm!).toBe(false);
      expect(zStrictV1PortalPublicViewOpen.safeParse(helperOpenPortalV1).success).toBe(true);
    }

    // 3. Open portal link v2 (portal_link_view_v2 + portal_link_open_v2 + portalView) returns full v2 fields.
    const rawOpenPortalV2 = await appPool.query<{ page: Record<string, unknown> }>(
      `SELECT page FROM ludy_projects.portal_link_view_v2($1)`,
      [openPortalTokenHash],
    );
    expect(rawOpenPortalV2.rows).toHaveLength(1);
    expect(rawOpenPortalV2.rows[0]!.page.milestones).toEqual([
      {
        id: milestone.id,
        name: 'Mốc bàn giao 1',
        status: 'open',
        targetDate: '2027-02-01',
        totalTasks: 1,
        doneTasks: 1,
        progressPct: 100,
      },
    ]);

    const helperOpenPortalV2 = await portalView(runtime, { token: openPortalToken });
    expect(helperOpenPortalV2).not.toBeNull();
    expect(helperOpenPortalV2?.requiresEmailOtp).toBe(false);
    if (helperOpenPortalV2 && !helperOpenPortalV2.requiresEmailOtp) {
      expect(helperOpenPortalV2.milestones).toEqual([
        {
          id: milestone.id,
          name: 'Mốc bàn giao 1',
          status: 'open',
          targetDate: '2027-02-01',
          totalTasks: 1,
          doneTasks: 1,
          progressPct: 100,
        },
      ]);
      expect(helperOpenPortalV2.tasks[0]?.milestoneId).toBe(milestone.id);
      expect(helperOpenPortalV2.tasks[0]?.latestVerdict).toBe('approved');
      expect(helperOpenPortalV2.intakeForm?.customQuestions).toEqual([
        { key: 'brand_name', label: 'Tên thương hiệu', type: 'text', required: true },
      ]);
    }

    // 4. OTP-verified portal link: v1 omits milestones/milestoneId/latestVerdict; v2 includes them.
    const helperOtpPortalV1 = await portalViewLegacyV1(runtime, { token: otpPortalToken }, otpEmailHash);
    expect(helperOtpPortalV1).not.toBeNull();
    expect(helperOtpPortalV1?.requiresEmailOtp).toBe(false);
    if (helperOtpPortalV1 && !helperOtpPortalV1.requiresEmailOtp) {
      expect('milestones' in helperOtpPortalV1).toBe(false);
      expect('milestoneId' in helperOtpPortalV1.tasks[0]!).toBe(false);
      expect('latestVerdict' in helperOtpPortalV1.tasks[0]!).toBe(false);
      expect(helperOtpPortalV1.intakeForm).toBeNull();
      expect(zStrictV1PortalPublicViewOpen.safeParse(helperOtpPortalV1).success).toBe(true);
    }

    const helperOtpPortalV2 = await portalView(runtime, { token: otpPortalToken }, otpEmailHash);
    expect(helperOtpPortalV2).not.toBeNull();
    expect(helperOtpPortalV2?.requiresEmailOtp).toBe(false);
    if (helperOtpPortalV2 && !helperOtpPortalV2.requiresEmailOtp) {
      expect(helperOtpPortalV2.milestones).toHaveLength(1);
      expect(helperOtpPortalV2.tasks[0]?.id).toBe(otpPortalTask.portalTask.id);
      expect(helperOtpPortalV2.tasks[0]?.milestoneId).toBe(milestone.id);
      expect(helperOtpPortalV2.tasks[0]?.latestVerdict).toBeNull();
    }

    // 5. Billing entitlement denial on both v1 and v2 helpers.
    expect(await projectIntakeViewLegacyV1(unentitledRuntime, { token: intakeToken })).toBeNull();
    expect(await projectIntakeView(unentitledRuntime, { token: intakeToken })).toBeNull();
    expect(await portalViewLegacyV1(unentitledRuntime, { token: openPortalToken })).toBeNull();
    expect(await portalView(unentitledRuntime, { token: openPortalToken })).toBeNull();
    expect(await portalViewLegacyV1(unentitledRuntime, { token: otpPortalToken }, otpEmailHash)).toBeNull();
    expect(await portalView(unentitledRuntime, { token: otpPortalToken }, otpEmailHash)).toBeNull();

    // 6. Disabled creator account immediately fails closed across both v1 and v2 SQL functions.
    try {
      await sqlAdmin(`UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1`, [memberId]);
      expect(
        (await appPool.query(`SELECT page FROM ludy_projects.project_intake_form_view($1)`, [intakeTokenHash])).rows,
      ).toHaveLength(0);
      expect(
        (await appPool.query(`SELECT page FROM ludy_projects.project_intake_form_view_v2($1)`, [intakeTokenHash])).rows,
      ).toHaveLength(0);
      expect(
        (await appPool.query(`SELECT page FROM ludy_projects.portal_link_view($1)`, [openPortalTokenHash])).rows,
      ).toHaveLength(0);
      expect(
        (await appPool.query(`SELECT page FROM ludy_projects.portal_link_view_v2($1)`, [openPortalTokenHash])).rows,
      ).toHaveLength(0);
      expect(
        (await appPool.query(`SELECT page FROM ludy_projects.portal_link_open($1, $2)`, [otpPortalTokenHash, otpEmailHash])).rows,
      ).toHaveLength(0);
      expect(
        (await appPool.query(`SELECT page FROM ludy_projects.portal_link_open_v2($1, $2)`, [otpPortalTokenHash, otpEmailHash])).rows,
      ).toHaveLength(0);
    } finally {
      await sqlAdmin(`UPDATE ludy_kernel.user_account SET disabled_at = NULL WHERE id = $1`, [memberId]);
    }

    // 7. Switching projects app off enforces org_app_on('projects') denial on BOTH v1 and v2 SQL and TS helpers.
    try {
      await exec(ownerId, 'kernel.org.set_app', { module: 'projects', enabled: false });

      expect(
        (await appPool.query(`SELECT page FROM ludy_projects.project_intake_form_view($1)`, [intakeTokenHash])).rows,
      ).toHaveLength(0);
      expect(
        (await appPool.query(`SELECT page FROM ludy_projects.project_intake_form_view_v2($1)`, [intakeTokenHash])).rows,
      ).toHaveLength(0);
      expect(
        (await appPool.query(`SELECT page FROM ludy_projects.portal_link_view($1)`, [openPortalTokenHash])).rows,
      ).toHaveLength(0);
      expect(
        (await appPool.query(`SELECT page FROM ludy_projects.portal_link_view_v2($1)`, [openPortalTokenHash])).rows,
      ).toHaveLength(0);
      expect(
        (await appPool.query(`SELECT page FROM ludy_projects.portal_link_open($1, $2)`, [otpPortalTokenHash, otpEmailHash])).rows,
      ).toHaveLength(0);
      expect(
        (await appPool.query(`SELECT page FROM ludy_projects.portal_link_open_v2($1, $2)`, [otpPortalTokenHash, otpEmailHash])).rows,
      ).toHaveLength(0);

      expect(await projectIntakeViewLegacyV1(runtime, { token: intakeToken })).toBeNull();
      expect(await projectIntakeView(runtime, { token: intakeToken })).toBeNull();
      expect(await portalViewLegacyV1(runtime, { token: openPortalToken })).toBeNull();
      expect(await portalView(runtime, { token: openPortalToken })).toBeNull();
      expect(await portalViewLegacyV1(runtime, { token: otpPortalToken }, otpEmailHash)).toBeNull();
      expect(await portalView(runtime, { token: otpPortalToken }, otpEmailHash)).toBeNull();
    } finally {
      await exec(ownerId, 'kernel.org.set_app', { module: 'projects', enabled: true });
    }

    // 8. EXECUTE privileges on all v1 and v2 definers are pinned exclusively to ludy_app.
    for (const fn of [
      'ludy_projects.project_intake_form_view(text)',
      'ludy_projects.project_intake_form_view_v2(text)',
      'ludy_projects.portal_link_view(text)',
      'ludy_projects.portal_link_view_v2(text)',
      'ludy_projects.portal_link_open(text,text)',
      'ludy_projects.portal_link_open_v2(text,text)',
    ]) {
      for (const role of ['public', 'ludy_tenant', 'ludy_worker', 'ludy_definer_tenant']) {
        const res = await sqlAdmin<{ ok: boolean }>(
          `SELECT has_function_privilege($1, $2, 'EXECUTE') AS ok`,
          [role, fn],
        );
        expect(res.rows[0]?.ok, `${role} must not execute ${fn}`).toBe(false);
      }
      const appPriv = await sqlAdmin<{ ok: boolean }>(
        `SELECT has_function_privilege('ludy_app', $1, 'EXECUTE') AS ok`,
        [fn],
      );
      expect(appPriv.rows[0]?.ok, `ludy_app executes ${fn}`).toBe(true);
    }
  });
});
