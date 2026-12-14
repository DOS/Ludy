// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 & HTTP edge tests for Wave 19A Slice 1 (#8700, Refs #8697, ADR-0062, ADR-0058, ADR-0053):
//   - Custom typed intake questions (text, textarea, select, date, url) on project_intake_form
//   - In-place edit (projects.intake_form.update) preserving client capability token and PII-free idempotency
//   - Atomic SQL validation of customAnswers (8-arg + 7-arg required checks, select options, dates, safe URLs, unknown keys)
//   - Public Client Portal allowlist-only milestone progress (zero unshared task / milestone leakage) + milestoneId + latestVerdict
//   - Cross-org, private-project (#2604), viewer, non-creator member, and agent isolation
//   - PDPL personal_data.find + personal_data.erase JSONB scrubbing on custom_questions and custom_answers.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  type ProjectIntakeFormCreateResult,
  type ProjectIntakeFormListResult,
  type ProjectIntakeFormUpdateResult,
  type ProjectIntakePublicView,
  type ProjectMilestone,
  type ProjectPortalLinkMutateResult,
  type ProjectPortalPublicView,
  type ProjectTriageListResult,
} from '@ludy/kernel-contract';
import {
  BlobNotFoundError,
  contentGeneration,
  Runtime,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { RateLimiter } from '../src/rate-limit.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

function makeMemoryBlobStore(): BlobStore {
  const map = new Map<string, Uint8Array>();
  return {
    put: async (key, bytes) => {
      map.set(key, bytes);
      return contentGeneration(sha256Hex(bytes));
    },
    get: async (key) => {
      const got = map.get(key);
      if (!got) throw new BlobNotFoundError(key);
      return got;
    },
    delete: async (key) => {
      map.delete(key);
    },
  };
}

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Wave 19A Slice 1: Intake Custom Questions, In-Place Edit, Portal Milestones & PDPL (#8700)', () => {
  const dbName = `ludy_test_wave19a_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let appPool: pg.Pool;
  let db: ReturnType<typeof createDb>;
  let runtime: Runtime;

  let orgId = '';
  let otherOrgId = '';
  let orgProjectId = '';
  let privateProjectId = '';
  const users: Record<string, string> = {};
  const store = makeMemoryBlobStore();

  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const asMfa = (who: string) => ({
    type: 'user' as const,
    userId: users[who] as string,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const exec = <O = unknown>(who: string, name: string, input: unknown, targetOrg = orgId, idemp = true) =>
    runtime.execute<O>(
      name,
      input,
      idemp ? { actor: asUser(who), orgId: targetOrg, idempotencyKey: randomUUID() } : { actor: asUser(who), orgId: targetOrg },
    );
  const ask = <O = unknown>(who: string, name: string, input: unknown, targetOrg = orgId) =>
    runtime.query<O>(name, input, { actor: asUser(who), orgId: targetOrg });
  const tokenSha256 = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');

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

  const jwtSecret = 'test-wave19a-s1-jwt-secret-0123456789abcdef';
  const buildEdgeApp = (entitled: readonly string[] = ['projects']) => {
    const config = loadConfig({
      DATABASE_URL: adminUrl,
      AUTH_JWT_SECRET: jwtSecret,
      AUTH_ISSUER: 'ludy-auth',
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
      PUBLIC_URL: 'https://localhost:8443/',
    });
    const rt = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      entitlements: async () => entitled,
    }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
    return createHttpApp({
      config,
      runtime: rt,
      store,
      authenticate: createAuthenticator(config, db),
      pool: appPool,
      aiEnabled: false,
      portalLimits: {
        views: new RateLimiter({ perMinute: 200 }),
        otpRequest: new RateLimiter({ perMinute: 100 }),
        emailOtpRequest: new RateLimiter({ perMinute: 100 }),
        otpVerify: new RateLimiter({ perMinute: 100 }),
        emailOtpVerify: new RateLimiter({ perMinute: 100 }),
        feedback: new RateLimiter({ perMinute: 100 }),
        deliverableDownload: new RateLimiter({ perMinute: 100 }),
        intakeViews: new RateLimiter({ perMinute: 200 }),
        intakeSubmits: new RateLimiter({ perMinute: 100 }),
        intakeFormSubmits: new RateLimiter({ perMinute: 100 }),
      },
    });
  };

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
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });

    for (const [k, email, name] of [
      ['owner', 'owner@w19a.test', 'Owner 19A'],
      ['member', 'member@w19a.test', 'Member 19A'],
      ['outsider', 'outsider@w19a.test', 'Outsider 19A'],
      ['viewer', 'viewer@w19a.test', 'Viewer 19A'],
      ['otherOwner', 'other@w19a.test', 'Other Org Owner'],
    ] as const) {
      users[k] = await upsertIdentity(db, {
        issuer: 'test',
        subject: `sub-${k}-${randomUUID()}`,
        email,
        name,
      });
    }

    const org = await createOrg(runtime, asUser('owner'), 'Studio Wave 19A', randomUUID());
    orgId = org.orgId;
    const otherOrg = await createOrg(runtime, asUser('otherOwner'), 'Other Wave 19A', randomUUID());
    otherOrgId = otherOrg.orgId;

    await exec('owner', 'kernel.org.set_app', { module: 'projects', enabled: true });
    await exec('otherOwner', 'kernel.org.set_app', { module: 'projects', enabled: true }, otherOrgId);

    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, users.member, users.outsider, users.viewer],
    );

    const createdProj = await exec<{ projectId: string }>('owner', 'projects.project.create', {
      name: 'Client Delivery 19A',
      visibility: 'org',
    });
    orgProjectId = createdProj.projectId;

    const privProj = await exec<{ projectId: string }>('owner', 'projects.project.create', {
      name: 'Private Strategy 19A',
      visibility: 'private',
      memberUserIds: [users.member!],
    });
    privateProjectId = privProj.projectId;
  }, 120_000);

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('creates intake form with custom questions, edits in place preserving client token, and atomically validates custom answers', async () => {
    const app = buildEdgeApp(['projects']);

    const created = await exec<ProjectIntakeFormCreateResult>(
      'owner',
      'projects.intake_form.create',
      {
        projectId: orgProjectId,
        title: 'Yêu cầu thiết kế v1',
        description: 'Gửi mô tả chi tiết yêu cầu',
        customQuestions: [
          {
            key: 'client_company',
            label: 'Tên doanh nghiệp',
            type: 'text',
            required: true,
            placeholder: 'VD: Công ty Minh Anh',
          },
          {
            key: 'deliverable_type',
            label: 'Loại hạng mục',
            type: 'select',
            required: true,
            options: ['Landing page', 'Mobile app', 'Brand kit'],
          },
          {
            key: 'launch_date',
            label: 'Ngày dự kiến ra mắt',
            type: 'date',
            required: false,
          },
          {
            key: 'reference_url',
            label: 'Liên kết tham khảo',
            type: 'url',
            required: false,
          },
        ],
      },
      orgId,
      false,
    );

    expect(created.form.customQuestions).toHaveLength(4);
    const originalToken = created.token;
    const originalHashRow = await sqlAdmin<{ token_hash: string }>(
      `SELECT token_hash FROM ludy_projects.project_intake_form WHERE org_id = $1 AND id = $2`,
      [orgId, created.form.id],
    );
    expect(originalHashRow.rows[0]?.token_hash).toBe(tokenSha256(originalToken));

    // Edit in-place without rotating token_hash; verify PII-free return and idempotency_key.response.
    const updateKey = randomUUID();
    const updated = await runtime.execute<ProjectIntakeFormUpdateResult>(
      'projects.intake_form.update',
      {
        intakeFormId: created.form.id,
        title: 'Yêu cầu thiết kế v2',
        description: 'Đã cập nhật câu hỏi tiếp nhận',
        expiryDays: 45,
        customQuestions: [
          {
            key: 'client_company',
            label: 'Tên doanh nghiệp (bắt buộc)',
            type: 'text',
            required: true,
            placeholder: 'VD: Công ty ABC',
          },
          {
            key: 'deliverable_type',
            label: 'Loại hạng mục',
            type: 'select',
            required: true,
            options: ['Landing page', 'Mobile app'],
          },
          {
            key: 'launch_date',
            label: 'Ngày ra mắt',
            type: 'date',
            required: true,
          },
          {
            key: 'reference_url',
            label: 'Liên kết tham khảo',
            type: 'url',
            required: false,
          },
          {
            key: 'extra_notes',
            label: 'Ghi chú thêm',
            type: 'textarea',
            required: false,
          },
        ],
      },
      { actor: asUser('owner'), orgId, idempotencyKey: updateKey },
    );

    expect(Object.keys(updated).sort()).toEqual(['expiresAt', 'id', 'projectId', 'state', 'updatedAt']);
    expect(updated.id).toBe(created.form.id);
    expect(updated.state).toBe('live');
    expect(updated.expiresAt).not.toBeNull();

    // Verify idempotency_key.response contains zero PII (no title/description/customQuestions).
    const idempRow = await sqlAdmin<{ response: Record<string, unknown> }>(
      `SELECT response FROM ludy_kernel.idempotency_key WHERE org_id = $1 AND key = $2`,
      [orgId, updateKey],
    );
    const idempJson = JSON.stringify(idempRow.rows[0]?.response ?? {});
    expect(idempJson).not.toContain('Yêu cầu thiết kế v2');
    expect(idempJson).not.toContain('Tên doanh nghiệp');

    // Verify token_hash is unchanged and SAME token reflects updated questions on public view.
    const afterHashRow = await sqlAdmin<{ token_hash: string }>(
      `SELECT token_hash FROM ludy_projects.project_intake_form WHERE org_id = $1 AND id = $2`,
      [orgId, created.form.id],
    );
    expect(afterHashRow.rows[0]?.token_hash).toBe(originalHashRow.rows[0]?.token_hash);

    const viewRes = await app.request('/api/projects/intake/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: originalToken }),
    });
    expect(viewRes.status).toBe(200);
    const viewBody = (await viewRes.json()) as ProjectIntakePublicView;
    expect(viewBody.title).toBe('Yêu cầu thiết kế v2');
    expect(viewBody.customQuestions?.map((q) => q.key)).toEqual([
      'client_company',
      'deliverable_type',
      'launch_date',
      'reference_url',
      'extra_notes',
    ]);

    // Clear expiry in place.
    const cleared = await exec<ProjectIntakeFormUpdateResult>('owner', 'projects.intake_form.update', {
      intakeFormId: created.form.id,
      clearExpiry: true,
    });
    expect(cleared.expiresAt).toBeNull();

    // Missing required questions via 7-arg path (no customAnswers) -> 422 rejected.
    const missingVia7Arg = await app.request('/api/projects/intake/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: originalToken,
        title: 'Thiếu câu hỏi bắt buộc',
      }),
    });
    expect(missingVia7Arg.status).toBe(422);

    // Missing one required question via 8-arg path -> 422 rejected.
    const missingRequired = await app.request('/api/projects/intake/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: originalToken,
        title: 'Thiếu ngày ra mắt',
        customAnswers: [
          { key: 'client_company', value: 'Công ty Sao Việt' },
          { key: 'deliverable_type', value: 'Landing page' },
        ],
      }),
    });
    expect(missingRequired.status).toBe(422);

    // Invalid select option -> 422 rejected (Brand kit was removed during in-place edit).
    const badSelect = await app.request('/api/projects/intake/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: originalToken,
        title: 'Chọn sai option',
        customAnswers: [
          { key: 'client_company', value: 'Công ty Sao Việt' },
          { key: 'deliverable_type', value: 'Brand kit' },
          { key: 'launch_date', value: '2026-12-20' },
        ],
      }),
    });
    expect(badSelect.status).toBe(422);

    // Invalid calendar date (2026-02-30) -> 422 rejected.
    const badDate = await app.request('/api/projects/intake/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: originalToken,
        title: 'Sai ngày',
        customAnswers: [
          { key: 'client_company', value: 'Công ty Sao Việt' },
          { key: 'deliverable_type', value: 'Landing page' },
          { key: 'launch_date', value: '2026-02-30' },
        ],
      }),
    });
    expect(badDate.status).toBe(422);

    // Unsafe javascript: URL -> 422 rejected.
    const badUrl = await app.request('/api/projects/intake/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: originalToken,
        title: 'URL nguy hiểm',
        customAnswers: [
          { key: 'client_company', value: 'Công ty Sao Việt' },
          { key: 'deliverable_type', value: 'Landing page' },
          { key: 'launch_date', value: '2026-12-20' },
          { key: 'reference_url', value: 'javascript:alert(1)' },
        ],
      }),
    });
    expect(badUrl.status).toBe(422);

    // Unknown question key -> 422 rejected.
    const unknownKey = await app.request('/api/projects/intake/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: originalToken,
        title: 'Khóa lạ',
        customAnswers: [
          { key: 'client_company', value: 'Công ty Sao Việt' },
          { key: 'deliverable_type', value: 'Landing page' },
          { key: 'launch_date', value: '2026-12-20' },
          { key: 'injected_key', value: 'unexpected' },
        ],
      }),
    });
    expect(unknownKey.status).toBe(422);

    // Valid submission -> 201 and stored with tainted = true and normalized customAnswers.
    const okSubmit = await app.request('/api/projects/intake/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: originalToken,
        title: 'Thiết kế landing page ra mắt Q1',
        priority: 'high',
        customAnswers: [
          { key: 'client_company', value: 'Công ty Sao Việt' },
          { key: 'deliverable_type', value: 'Landing page' },
          { key: 'launch_date', value: '2026-12-20' },
          { key: 'reference_url', value: 'https://example.com/brief' },
          { key: 'extra_notes', value: 'Ưu tiên bản di động' },
        ],
      }),
    });
    expect(okSubmit.status).toBe(201);

    const triage = await ask<ProjectTriageListResult>('owner', 'projects.triage.list', { projectId: orgProjectId });
    const item = triage.items.find((it) => it.title === 'Thiết kế landing page ra mắt Q1');
    expect(item).toBeDefined();
    expect(item?.tainted).toBe(true);
    expect(item?.sourceType).toBe('projects.intake_form');
    expect(item?.customAnswers).toEqual([
      { key: 'client_company', label: 'Tên doanh nghiệp (bắt buộc)', type: 'text', value: 'Công ty Sao Việt' },
      { key: 'deliverable_type', label: 'Loại hạng mục', type: 'select', value: 'Landing page' },
      { key: 'launch_date', label: 'Ngày ra mắt', type: 'date', value: '2026-12-20' },
      { key: 'reference_url', label: 'Liên kết tham khảo', type: 'url', value: 'https://example.com/brief' },
      { key: 'extra_notes', label: 'Ghi chú thêm', type: 'textarea', value: 'Ưu tiên bản di động' },
    ]);

    // Revoking the form prevents further in-place edits with 409 PROJECT_INTAKE_FORM_REVOKED
    // and omits customQuestions PII from revoke's idempotency-cached response.
    const revokeKey = randomUUID();
    await runtime.execute(
      'projects.intake_form.revoke',
      { intakeFormId: created.form.id },
      { actor: asUser('owner'), orgId, idempotencyKey: revokeKey },
    );
    const revokeIdempRow = await sqlAdmin<{ response: Record<string, unknown> }>(
      `SELECT response FROM ludy_kernel.idempotency_key WHERE org_id = $1 AND key = $2`,
      [orgId, revokeKey],
    );
    expect(JSON.stringify(revokeIdempRow.rows[0]?.response ?? {})).not.toContain('Tên doanh nghiệp');

    await expect(
      exec('owner', 'projects.intake_form.update', {
        intakeFormId: created.form.id,
        title: 'Không được sửa sau khi thu hồi',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_INTAKE_FORM_REVOKED', status: 409 });

    // Triage write commands omit customAnswers from idempotency-cached responses.
    const snoozeKey = randomUUID();
    await runtime.execute(
      'projects.triage.snooze',
      { itemId: item!.id, snoozedUntil: new Date(Date.now() + 3600_000).toISOString() },
      { actor: asUser('owner'), orgId, idempotencyKey: snoozeKey },
    );
    const snoozeIdempRow = await sqlAdmin<{ response: Record<string, unknown> }>(
      `SELECT response FROM ludy_kernel.idempotency_key WHERE org_id = $1 AND key = $2`,
      [orgId, snoozeKey],
    );
    expect(JSON.stringify(snoozeIdempRow.rows[0]?.response ?? {})).not.toContain('Công ty Sao Việt');
  });

  it('derives public Client Portal milestones strictly from allowlisted portal_task rows and exposes milestoneId + latestVerdict', async () => {
    const app = buildEdgeApp(['projects']);

    const { milestone: milestoneA } = await exec<{ milestone: ProjectMilestone }>('owner', 'projects.milestone.create', {
      projectId: orgProjectId,
      name: 'Giai đoạn 1: Thiết kế giao diện',
      targetOn: '2026-12-31',
    });
    const { milestone: milestoneB } = await exec<{ milestone: ProjectMilestone }>('owner', 'projects.milestone.create', {
      projectId: orgProjectId,
      name: 'Giai đoạn nội bộ bí mật (không chia sẻ)',
      targetOn: '2027-01-15',
    });

    // Milestone A has 4 internal tasks: 2 shared (1 done, 1 todo) + 2 unshared (1 done, 1 todo).
    const aSharedDone = await exec<{ taskId: string }>('owner', 'projects.task.create', {
      projectId: orgProjectId,
      title: 'Wireframe trang chủ',
      milestoneId: milestoneA.id,
      assigneePositionId: null,
    });
    await exec('owner', 'kernel.task.set_status', { id: aSharedDone.taskId, status: 'done' });

    const aSharedTodo = await exec<{ taskId: string }>('owner', 'projects.task.create', {
      projectId: orgProjectId,
      title: 'UI trang báo giá',
      milestoneId: milestoneA.id,
      assigneePositionId: null,
    });

    const aUnsharedDone = await exec<{ taskId: string }>('owner', 'projects.task.create', {
      projectId: orgProjectId,
      title: 'Nội bộ: cấu hình server staging',
      milestoneId: milestoneA.id,
      assigneePositionId: null,
    });
    await exec('owner', 'kernel.task.set_status', { id: aUnsharedDone.taskId, status: 'done' });

    await exec<{ taskId: string }>('owner', 'projects.task.create', {
      projectId: orgProjectId,
      title: 'Nội bộ: đánh giá bảo mật',
      milestoneId: milestoneA.id,
      assigneePositionId: null,
    });

    // Milestone B has 1 internal task, 0 allowlisted on the portal.
    await exec<{ taskId: string }>('owner', 'projects.task.create', {
      projectId: orgProjectId,
      title: 'Nội bộ: ngân sách nội bộ',
      milestoneId: milestoneB.id,
      assigneePositionId: null,
    });

    const portalToken = randomBytes(32).toString('base64url');
    const createdLink = await exec<ProjectPortalLinkMutateResult>('owner', 'projects.portal.link.create', {
      projectId: orgProjectId,
      label: 'Cổng theo dõi giai đoạn 1',
      allowClientFeedback: true,
      showDueDate: true,
      tokenHash: tokenSha256(portalToken),
    });

    const added1 = await exec<{ portalTask: { id: string } }>('owner', 'projects.portal.task.add', {
      portalLinkId: createdLink.link.id,
      taskId: aSharedDone.taskId,
      clientTitle: 'Bàn giao Wireframe trang chủ',
    });
    const added2 = await exec<{ portalTask: { id: string } }>('owner', 'projects.portal.task.add', {
      portalLinkId: createdLink.link.id,
      taskId: aSharedTodo.taskId,
      clientTitle: 'Bàn giao UI trang báo giá',
    });

    // Create an active intake form with custom questions so embedded intakeForm also exposes customQuestions.
    await exec<ProjectIntakeFormCreateResult>(
      'owner',
      'projects.intake_form.create',
      {
        projectId: orgProjectId,
        title: 'Biểu mẫu gắn trong cổng khách hàng',
        customQuestions: [{ key: 'channel', label: 'Kênh ưu tiên', type: 'text', required: false }],
      },
      orgId,
      false,
    );

    // Submit 2 feedbacks on task 1: changes_requested first, then approved -> latestVerdict must be 'approved'.
    const fb1 = await app.request('/api/projects/portal/feedback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: portalToken,
        portalTaskId: added1.portalTask.id,
        verdict: 'changes_requested',
        authorName: 'Anh Nam',
        body: 'Chỉnh lại font tiêu đề',
      }),
    });
    expect(fb1.status).toBe(201);

    const fb2 = await app.request('/api/projects/portal/feedback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: portalToken,
        portalTaskId: added1.portalTask.id,
        verdict: 'approved',
        authorName: 'Anh Nam',
        body: 'Bản mới đã ổn',
      }),
    });
    expect(fb2.status).toBe(201);

    const openRes = await app.request('/api/projects/portal/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: portalToken }),
    });
    expect(openRes.status).toBe(200);
    const openBody = (await openRes.json()) as ProjectPortalPublicView;
    expect(openBody.requiresEmailOtp).toBe(false);
    if (openBody.requiresEmailOtp) throw new Error('Expected open portal view');

    // Strictly Milestone A only, counting ONLY the 2 allowlisted tasks (1 done / 2 total = 50%).
    expect(openBody.milestones).toEqual([
      {
        id: milestoneA.id,
        name: 'Giai đoạn 1: Thiết kế giao diện',
        status: 'open',
        targetDate: '2026-12-31',
        totalTasks: 2,
        doneTasks: 1,
        progressPct: 50,
      },
    ]);
    expect(JSON.stringify(openBody)).not.toContain('Giai đoạn nội bộ bí mật');
    expect(JSON.stringify(openBody)).not.toContain(milestoneB.id);

    const task1 = openBody.tasks.find((t) => t.id === added1.portalTask.id);
    const task2 = openBody.tasks.find((t) => t.id === added2.portalTask.id);
    expect(task1?.milestoneId).toBe(milestoneA.id);
    expect(task1?.latestVerdict).toBe('approved');
    expect(task2?.milestoneId).toBe(milestoneA.id);
    expect(task2?.latestVerdict).toBeNull();
    expect(openBody.intakeForm?.customQuestions).toEqual([
      { key: 'channel', label: 'Kênh ưu tiên', type: 'text', required: false },
    ]);

    // When showDueDate is disabled on the portal link, milestone.targetDate is hidden (null).
    await exec('owner', 'projects.portal.link.update', {
      portalLinkId: createdLink.link.id,
      showDueDate: false,
    });
    const noDateRes = await app.request('/api/projects/portal/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: portalToken }),
    });
    expect(noDateRes.status).toBe(200);
    const noDateBody = (await noDateRes.json()) as ProjectPortalPublicView;
    expect(noDateBody.requiresEmailOtp).toBe(false);
    if (!noDateBody.requiresEmailOtp) {
      expect(noDateBody.milestones?.[0]?.targetDate).toBeNull();
    }
  });

  it('enforces cross-org, private-project, non-creator member, viewer, and agent isolation on intake_form.update', async () => {
    const ownerForm = await exec<ProjectIntakeFormCreateResult>(
      'owner',
      'projects.intake_form.create',
      { projectId: orgProjectId, title: 'Biểu mẫu của chủ sở hữu' },
      orgId,
      false,
    );
    const privForm = await exec<ProjectIntakeFormCreateResult>(
      'member',
      'projects.intake_form.create',
      { projectId: privateProjectId, title: 'Biểu mẫu dự án riêng tư' },
      orgId,
      false,
    );

    // Cross-org isolation -> 404.
    await expect(
      exec(
        'otherOwner',
        'projects.intake_form.update',
        { intakeFormId: ownerForm.form.id, title: 'Cross-org hijack' },
        otherOrgId,
      ),
    ).rejects.toMatchObject({ status: 404 });

    // Private-project non-member isolation -> 404.
    await expect(
      exec('outsider', 'projects.intake_form.update', {
        intakeFormId: privForm.form.id,
        title: 'Outsider hijack',
      }),
    ).rejects.toMatchObject({ status: 404 });

    // Regular member who did not create owner's form -> 403 FORBIDDEN.
    await expect(
      exec('member', 'projects.intake_form.update', {
        intakeFormId: ownerForm.form.id,
        title: 'Member hijack',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Viewer cannot create or update intake forms -> 403.
    await expect(
      exec('viewer', 'projects.intake_form.update', {
        intakeFormId: ownerForm.form.id,
        title: 'Viewer hijack',
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Agent actor cannot execute projects.intake_form.update.
    await expect(
      runtime.execute(
        'projects.intake_form.update',
        { intakeFormId: ownerForm.form.id, title: 'Agent hijack' },
        {
          actor: { type: 'agent', agentId: randomUUID(), runId: randomUUID() },
          orgId,
          idempotencyKey: randomUUID(),
        },
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('finds and erases PDPL PII inside project_intake_form.custom_questions and project_triage_item.custom_answers while preserving valid JSON structure', async () => {
    const app = buildEdgeApp(['projects']);
    const piiEmail = 'pdpl19a@example.com';

    const form = await exec<ProjectIntakeFormCreateResult>(
      'owner',
      'projects.intake_form.create',
      {
        projectId: orgProjectId,
        title: 'Biểu mẫu khảo sát PDPL',
        customQuestions: [
          {
            key: 'contact_person',
            label: `Người phụ trách (${piiEmail})`,
            type: 'text',
            required: true,
            placeholder: `Gửi tới ${piiEmail}`,
          },
          {
            key: 'reviewer_pick',
            label: 'Người duyệt',
            type: 'select',
            required: true,
            options: [`Trưởng nhóm ${piiEmail}`, 'Khác'],
          },
        ],
      },
      orgId,
      false,
    );

    const subRes = await app.request('/api/projects/intake/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: form.token,
        title: 'Yêu cầu kiểm thử PDPL',
        customAnswers: [
          { key: 'contact_person', value: `Liên hệ ${piiEmail}` },
          { key: 'reviewer_pick', value: `Trưởng nhóm ${piiEmail}` },
        ],
      }),
    });
    expect(subRes.status).toBe(201);

    const found = await runtime.execute<{ matches: Array<{ column: string }> }>(
      'kernel.personal_data.find',
      { value: piiEmail },
      { actor: asMfa('owner'), orgId, idempotencyKey: randomUUID() },
    );
    const matchedCols = found.matches.map((m) => m.column);
    expect(matchedCols).toContain('ludy_projects.project_intake_form.custom_questions');
    expect(matchedCols).toContain('ludy_projects.project_triage_item.custom_answers');

    const erased = await runtime.execute<{ erased: Array<{ column: string; rows: number }> }>(
      'kernel.personal_data.erase',
      { value: piiEmail },
      { actor: asMfa('owner'), orgId, idempotencyKey: randomUUID() },
    );
    const qsErase = erased.erased.find((e) => e.column === 'ludy_projects.project_intake_form.custom_questions');
    const ansErase = erased.erased.find((e) => e.column === 'ludy_projects.project_triage_item.custom_answers');
    expect(qsErase?.rows ?? 0).toBeGreaterThanOrEqual(1);
    expect(ansErase?.rows ?? 0).toBeGreaterThanOrEqual(1);

    // Verify raw DB JSONB no longer contains the PII email and still parses cleanly through queries.
    const formAfter = await sqlAdmin<{ custom_questions: unknown }>(
      `SELECT custom_questions FROM ludy_projects.project_intake_form WHERE org_id = $1 AND id = $2`,
      [orgId, form.form.id],
    );
    expect(JSON.stringify(formAfter.rows[0]?.custom_questions)).not.toContain(piiEmail);
    expect(Array.isArray(formAfter.rows[0]?.custom_questions)).toBe(true);

    const listedForms = await ask<ProjectIntakeFormListResult>('owner', 'projects.intake_form.list', {
      projectId: orgProjectId,
    });
    const scrubbedForm = listedForms.forms.find((f) => f.id === form.form.id);
    expect(scrubbedForm?.customQuestions).toHaveLength(2);
    expect(scrubbedForm?.customQuestions[0]?.key).toBe('contact_person');
    expect(scrubbedForm?.customQuestions[0]?.label).not.toContain(piiEmail);
    expect(scrubbedForm?.customQuestions[0]?.placeholder).not.toContain(piiEmail);
    expect(scrubbedForm?.customQuestions[1]?.options?.[0]).not.toContain(piiEmail);

    const triageAfter = await ask<ProjectTriageListResult>('owner', 'projects.triage.list', {
      projectId: orgProjectId,
    });
    const scrubbedTriage = triageAfter.items.find((it) => it.title === 'Yêu cầu kiểm thử PDPL');
    expect(scrubbedTriage?.customAnswers).toHaveLength(2);
    expect(JSON.stringify(scrubbedTriage?.customAnswers)).not.toContain(piiEmail);
    expect(scrubbedTriage?.customAnswers?.[0]?.key).toBe('contact_person');
    expect(scrubbedTriage?.customAnswers?.[1]?.key).toBe('reviewer_pick');
  });
});
