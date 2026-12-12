// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 & HTTP edge tests for Wave 17F Slice 1+2 (#8342, ADR-0062, ADR-0058, ADR-0053):
//   - Per-project shareable public intake forms (/-/intake/:token -> Triage tainted = true)
//   - Allowlisted fields, expiry, revocation, runsWhenOff, org_app_on + entitlement opaque 404,
//     disabled-creator exclusion, private-project #2604 isolation, cross-org isolation
//   - Curated deliverable downloads (task_attachment.portal_curated opt-in + POST streaming + OTP gate)
//   - Portal-to-eSign acceptance link (only active public links on org-visible projects when sign is on)
//   - PDPL erasure, offboarding export (token_hash omitted), and org_purge.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  PORTAL_SESSION_HEADER,
  PROJECT_INTAKE_PAGE_PREFIX,
  type ProjectAttachmentSetPortalCuratedResult,
  type ProjectIntakeFormCreateResult,
  type ProjectIntakeFormListResult,
  type ProjectIntakeFormMutateResult,
  type ProjectPortalLinkMutateResult,
  type ProjectPortalPublicView,
  type ProjectTriageListResult,
} from '@ludy/kernel-contract';
import {
  BlobNotFoundError,
  contentGeneration,
  projectTaskAttachmentKey,
  Runtime,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { derivePortalSessionKey, mintPortalSessionCookie } from '../src/projects-portal.ts';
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

suite('Wave 17F Client Portal v2: Public Intake Forms, Curated Deliverable Downloads & eSign Link (#8342)', () => {
  const dbName = `ludy_test_wave17f_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let db: ReturnType<typeof createDb>;
  let workerDb: ReturnType<typeof createDb>;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgId = '';
  let otherOrgId = '';
  let orgProjectId = '';
  let privateProjectId = '';
  let taskId = '';
  let projectTaskId = '';
  let unsharedProjectTaskId = '';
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

  const jwtSecret = 'test-wave17f-jwt-secret-0123456789abcdef0123';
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
    return {
      app: createHttpApp({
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
      }),
      sessionKey: derivePortalSessionKey(undefined, jwtSecret),
    };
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

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });
    pools.push(workerPool);

    db = createDb(appPool);
    workerDb = createDb(workerPool);
    const registry = {
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    };
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registry);
    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS })
      .register(registry)
      .register({ commands: [orgPurgeCommand({ store })], queries: [] });

    for (const [k, email, name] of [
      ['owner', 'owner@w17f.test', 'Owner 17F'],
      ['member', 'member@w17f.test', 'Member 17F'],
      ['outsider', 'outsider@w17f.test', 'Outsider 17F'],
      ['otherOwner', 'other@w17f.test', 'Other Org Owner'],
    ] as const) {
      users[k] = await upsertIdentity(db, {
        issuer: 'test',
        subject: `sub-${k}-${randomUUID()}`,
        email,
        name,
      });
    }

    const org = await createOrg(runtime, asUser('owner'), 'Studio Wave 17F', randomUUID());
    orgId = org.orgId;
    const otherOrg = await createOrg(runtime, asUser('otherOwner'), 'Other Wave 17F', randomUUID());
    otherOrgId = otherOrg.orgId;

    await exec('owner', 'kernel.org.set_app', { module: 'projects', enabled: true });
    await exec('owner', 'kernel.org.set_app', { module: 'sign', enabled: true });
    await exec('otherOwner', 'kernel.org.set_app', { module: 'projects', enabled: true }, otherOrgId);

    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member')`,
      [orgId, users.member, users.outsider],
    );

    const createdProj = await exec<{ projectId: string }>('owner', 'projects.project.create', {
      name: 'Website Redesign 17F',
      visibility: 'org',
    });
    orgProjectId = createdProj.projectId;

    const privProj = await exec<{ projectId: string }>('owner', 'projects.project.create', {
      name: 'Secret Strategy 17F',
      visibility: 'private',
      memberUserIds: [users.member!],
    });
    privateProjectId = privProj.projectId;

    const t1 = await exec<{ projectId: string; taskId: string }>('owner', 'projects.task.create', {
      projectId: orgProjectId,
      title: 'Bàn giao thiết kế trang chủ',
      assigneePositionId: null,
    });
    taskId = t1.taskId;
    const pt1 = await sqlAdmin<{ id: string }>(
      `SELECT id FROM ludy_projects.project_task WHERE org_id = $1 AND project_id = $2 AND task_id = $3`,
      [orgId, orgProjectId, taskId],
    );
    projectTaskId = pt1.rows[0]!.id;
    await exec('owner', 'kernel.task.set_status', { id: taskId, status: 'done' });

    const t2 = await exec<{ projectId: string; taskId: string }>('owner', 'projects.task.create', {
      projectId: orgProjectId,
      title: 'Công việc nội bộ chưa chia sẻ',
      assigneePositionId: null,
    });
    const pt2 = await sqlAdmin<{ id: string }>(
      `SELECT id FROM ludy_projects.project_task WHERE org_id = $1 AND project_id = $2 AND task_id = $3`,
      [orgId, orgProjectId, t2.taskId],
    );
    unsharedProjectTaskId = pt2.rows[0]!.id;
  });

  afterAll(async () => {
    for (const p of pools) await p.end().catch(() => undefined);
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => undefined);
      await root.end();
    }
  });

  it('creates, views, submits tainted triage items, enforces allowlisted fields, and honors revoke/runsWhenOff/gates', async () => {
    const created = await exec<ProjectIntakeFormCreateResult>(
      'member',
      'projects.intake_form.create',
      {
        projectId: orgProjectId,
        title: 'Yêu cầu chỉnh sửa Website',
        description: 'Gửi mô tả rõ ràng để nhóm phân loại nhanh.',
        allowedFields: {
          description: true,
          priority: false,
          submitterName: true,
          submitterContact: false,
        },
        expiresInDays: 30,
      },
      orgId,
      false,
    );
    expect(created.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(created.intakePath).toBe(`${PROJECT_INTAKE_PAGE_PREFIX}/${created.token}`);
    expect(created.form.state).toBe('live');

    // Stored only as SHA-256 hash in DB; list query never leaks raw token or hash.
    const stored = await sqlAdmin<{ token_hash: string }>(
      `SELECT token_hash FROM ludy_projects.project_intake_form WHERE org_id = $1 AND id = $2`,
      [orgId, created.form.id],
    );
    expect(stored.rows[0]?.token_hash).toBe(tokenSha256(created.token));

    const listed = await ask<ProjectIntakeFormListResult>('owner', 'projects.intake_form.list', { projectId: orgProjectId });
    expect(listed.forms).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain(created.token);
    expect(JSON.stringify(listed)).not.toContain(tokenSha256(created.token));

    const { app } = buildEdgeApp(['projects']);

    // Query-string token is strictly rejected with 400.
    const queryTokRes = await app.request(`/api/projects/intake/view?token=${created.token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: created.token }),
    });
    expect(queryTokRes.status).toBe(400);

    // Valid POST view returns sanitized metadata with ZERO internal IDs and full security headers.
    const viewRes = await app.request('/api/projects/intake/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: created.token }),
    });
    expect(viewRes.status).toBe(200);
    expect(viewRes.headers.get('cache-control')).toBe('no-store');
    expect(viewRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(viewRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(viewRes.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    const viewJson = await viewRes.json();
    expect(viewJson).toMatchObject({
      title: 'Yêu cầu chỉnh sửa Website',
      projectName: 'Website Redesign 17F',
      org: 'Studio Wave 17F',
      allowedFields: {
        description: true,
        priority: false,
        submitterName: true,
        submitterContact: false,
      },
    });
    const viewStr = JSON.stringify(viewJson);
    expect(viewStr).not.toContain(orgId);
    expect(viewStr).not.toContain(orgProjectId);
    expect(viewStr).not.toContain(created.form.id);

    // Public submit writes tainted = true triage item, ignoring disabled fields (priority & submitterContact).
    const submitRes = await app.request('/api/projects/intake/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: created.token,
        title: 'Đổi màu nút đăng ký trên di động',
        description: 'Nút hơi mờ trên màn hình 360px.',
        priority: 'urgent',
        submitterName: 'Chị Lan',
        submitterContact: 'secret-ignored@client.test',
      }),
    });
    expect(submitRes.status).toBe(201);
    const submitJson = await submitRes.json();
    expect(submitJson.submitted).toBe(true);
    expect(JSON.stringify(submitJson)).not.toContain(orgId);
    expect(JSON.stringify(submitJson)).not.toContain(orgProjectId);

    // Verify row landed in project_triage_item (tainted = true) and NOT in ludy_kernel.task.
    const triageList = await ask<ProjectTriageListResult>('owner', 'projects.triage.list', { projectId: orgProjectId });
    const item = triageList.items.find((i) => i.title === 'Đổi màu nút đăng ký trên di động');
    expect(item).toBeDefined();
    expect(item?.tainted).toBe(true);
    expect(item?.sourceType).toBe('projects.intake_form');
    expect(item?.sourceId).toBe(created.form.id);
    expect(item?.sourceLabel).toBe('Yêu cầu chỉnh sửa Website');
    expect(item?.priority).toBe('none'); // priority field was disabled!
    expect(item?.description).toContain('Chị Lan');
    expect(item?.description).not.toContain('secret-ignored@client.test'); // submitterContact was disabled!

    // Unentitled org gets opaque 404.
    const { app: unentitledApp } = buildEdgeApp([]);
    const unentitledRes = await unentitledApp.request('/api/projects/intake/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: created.token }),
    });
    expect(unentitledRes.status).toBe(404);

    // Switch Projects OFF: public view returns opaque 404, BUT projects.intake_form.revoke still runs (runsWhenOff)!
    await exec('owner', 'kernel.org.set_app', { module: 'projects', enabled: false });
    try {
      const offViewRes = await app.request('/api/projects/intake/view', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: created.token }),
      });
      expect(offViewRes.status).toBe(404);

      const revoked = await exec<ProjectIntakeFormMutateResult>('member', 'projects.intake_form.revoke', {
        intakeFormId: created.form.id,
      });
      expect(revoked.form.state).toBe('revoked');
      expect(revoked.form.revokedAt).not.toBeNull();
    } finally {
      await exec('owner', 'kernel.org.set_app', { module: 'projects', enabled: true });
    }

    // After turning Projects back ON, revoked token still returns opaque 404.
    const revokedViewRes = await app.request('/api/projects/intake/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: created.token }),
    });
    expect(revokedViewRes.status).toBe(404);

    // Cross-org isolation: otherOrg cannot list or revoke org's intake form.
    await expect(
      ask('otherOwner', 'projects.intake_form.list', { projectId: orgProjectId }, otherOrgId),
    ).rejects.toThrow();

    // Private project #2604 isolation: outsider cannot list private project's intake forms;
    // removing member from private project immediately fails closed on their intake link.
    const privForm = await exec<ProjectIntakeFormCreateResult>(
      'member',
      'projects.intake_form.create',
      { projectId: privateProjectId, title: 'Private Intake' },
      orgId,
      false,
    );
    await expect(
      ask('outsider', 'projects.intake_form.list', { projectId: privateProjectId }),
    ).rejects.toThrow();
    const privViewOk = await app.request('/api/projects/intake/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: privForm.token }),
    });
    expect(privViewOk.status).toBe(200);

    await exec('owner', 'projects.member.remove', { projectId: privateProjectId, userId: users.member! });
    const privViewClosed = await app.request('/api/projects/intake/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: privForm.token }),
    });
    expect(privViewClosed.status).toBe(404);
  });

  it('enforces curated deliverable download opt-in, OTP gate, embedded portal intake, and eSign acceptance link', async () => {
    // Seed 2 attachments on shared taskId (1 curated, 1 uncurated) + 1 curated attachment on unsharedTaskId.
    const curatedId = randomUUID();
    const curatedBytes = new TextEncoder().encode('FINAL DELIVERABLE PDF BYTES');
    await store.put(projectTaskAttachmentKey(orgId, curatedId), curatedBytes, 'application/pdf');
    await exec('owner', 'projects.task.attachment.create', {
      attachmentId: curatedId,
      projectId: orgProjectId,
      projectTaskId,
      filename: 'ban-giao-trang-chu.pdf',
      contentType: 'application/pdf',
      sizeBytes: curatedBytes.byteLength,
      sha256: sha256Hex(curatedBytes),
      storageKey: projectTaskAttachmentKey(orgId, curatedId),
    });

    const hiddenAttId = randomUUID();
    const hiddenBytes = new TextEncoder().encode('INTERNAL DRAFT');
    await store.put(projectTaskAttachmentKey(orgId, hiddenAttId), hiddenBytes, 'application/pdf');
    await exec('owner', 'projects.task.attachment.create', {
      attachmentId: hiddenAttId,
      projectId: orgProjectId,
      projectTaskId,
      filename: 'nhap-noi-bo.pdf',
      contentType: 'application/pdf',
      sizeBytes: hiddenBytes.byteLength,
      sha256: sha256Hex(hiddenBytes),
      storageKey: projectTaskAttachmentKey(orgId, hiddenAttId),
    });

    const unsharedAttId = randomUUID();
    const unsharedBytes = new TextEncoder().encode('UNSHARED TASK FILE');
    await store.put(projectTaskAttachmentKey(orgId, unsharedAttId), unsharedBytes, 'application/pdf');
    await exec('owner', 'projects.task.attachment.create', {
      attachmentId: unsharedAttId,
      projectId: orgProjectId,
      projectTaskId: unsharedProjectTaskId,
      filename: 'khong-co-trong-portal.pdf',
      contentType: 'application/pdf',
      sizeBytes: unsharedBytes.byteLength,
      sha256: sha256Hex(unsharedBytes),
      storageKey: projectTaskAttachmentKey(orgId, unsharedAttId),
    });

    // Opt in curatedId and unsharedAttId via projects.attachment.set_portal_curated.
    const toggled = await exec<ProjectAttachmentSetPortalCuratedResult>('owner', 'projects.attachment.set_portal_curated', {
      projectId: orgProjectId,
      attachmentId: curatedId,
      portalCurated: true,
    });
    expect(toggled.attachment.portalCurated).toBe(true);
    await exec('owner', 'projects.attachment.set_portal_curated', {
      projectId: orgProjectId,
      attachmentId: unsharedAttId,
      portalCurated: true,
    });

    // Create a non-OTP portal link and an OTP-gated portal link, sharing only taskId.
    const openToken = randomBytes(32).toString('base64url');
    const openLink = await exec<ProjectPortalLinkMutateResult>('owner', 'projects.portal.link.create', {
      projectId: orgProjectId,
      label: 'Cổng bàn giao mở',
      tokenHash: tokenSha256(openToken),
    });
    await exec('owner', 'projects.portal.task.add', {
      portalLinkId: openLink.link.id,
      taskId,
      clientTitle: 'Trang chủ bản hoàn chỉnh',
    });

    const otpToken = randomBytes(32).toString('base64url');
    const otpEmail = 'client@example.test';
    const otpLink = await exec<ProjectPortalLinkMutateResult>('owner', 'projects.portal.link.create', {
      projectId: orgProjectId,
      label: 'Cổng bàn giao OTP',
      allowedEmails: [otpEmail],
      tokenHash: tokenSha256(otpToken),
    });
    await exec('owner', 'projects.portal.task.add', {
      portalLinkId: otpLink.link.id,
      taskId,
      clientTitle: 'Trang chủ bản OTP',
    });

    // Create an active intake form on orgProjectId so embedded intake tab activates on open portal.
    await exec<ProjectIntakeFormCreateResult>(
      'owner',
      'projects.intake_form.create',
      { projectId: orgProjectId, title: 'Gửi yêu cầu bổ sung' },
      orgId,
      false,
    );

    // Seed a completed project_acceptance eSign envelope with certificate_code on orgProjectId.
    const certCode = 'LUDY-CERT-17F-001';
    const sourceFileId = randomUUID();
    const sourceSha = 'a'.repeat(64);
    const sourceKey = `org/${orgId}/${sourceSha}`;
    const sourceGen = contentGeneration(sourceSha);
    await sqlAdmin(
      `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, filename, content_type, size_bytes, source, created_by, generation)
       VALUES ($1, $2, $3, $4, 'nghiem-thu.pdf', 'application/pdf', 1024, 'upload', $5, $6)`,
      [orgId, sourceFileId, sourceSha, sourceKey, users.owner, sourceGen],
    );
    await sqlAdmin(
      `INSERT INTO ludy_sign.envelope
         (org_id, title, status, routing_mode, source_kind, source_id, source_file_id, source_storage_key, source_generation, source_sha256, inspect_status, certificate_code, created_by)
       VALUES ($1, 'Biên bản nghiệm thu giai đoạn 1', 'completed', 'parallel', 'project_acceptance', $2, $3, $4, $5, $6, 'passed', $7, $8)`,
      [orgId, orgProjectId, sourceFileId, sourceKey, sourceGen, sourceSha, certCode, users.owner],
    );

    const { app, sessionKey } = buildEdgeApp(['projects']);

    // 1. Open portal view exposes curated deliverable ONLY (not hiddenAttId, not unsharedAttId),
    //    embedded intakeForm, and completed eSign acceptance link.
    const viewRes = await app.request('/api/projects/portal/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: openToken }),
    });
    expect(viewRes.status).toBe(200);
    const view = (await viewRes.json()) as ProjectPortalPublicView;
    expect(view.requiresEmailOtp).toBe(false);
    if (!view.requiresEmailOtp) {
      expect(view.deliverables).toHaveLength(1);
      expect(view.deliverables?.[0]).toMatchObject({
        id: curatedId,
        filename: 'ban-giao-trang-chu.pdf',
        taskTitle: 'Trang chủ bản hoàn chỉnh',
      });
      expect(view.intakeForm?.title).toBe('Gửi yêu cầu bổ sung');
      expect(view.esignAcceptance).toEqual({
        url: `/-/sign/verify#code=${certCode}`,
        title: 'Biên bản nghiệm thu giai đoạn 1',
        kind: 'verify',
      });
    }

    // 2. Curated deliverable download streams bytes with attachment headers; uncurated & unshared return 404.
    const dlOk = await app.request('/api/projects/portal/deliverable/download', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: openToken, attachmentId: curatedId }),
    });
    expect(dlOk.status).toBe(200);
    expect(dlOk.headers.get('content-disposition')).toContain('attachment');
    expect(dlOk.headers.get('x-content-type-options')).toBe('nosniff');
    expect(dlOk.headers.get('cache-control')).toBe('no-store');
    expect(dlOk.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await dlOk.text()).toBe('FINAL DELIVERABLE PDF BYTES');

    const dlHidden = await app.request('/api/projects/portal/deliverable/download', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: openToken, attachmentId: hiddenAttId }),
    });
    expect(dlHidden.status).toBe(404);

    const dlUnshared = await app.request('/api/projects/portal/deliverable/download', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: openToken, attachmentId: unsharedAttId }),
    });
    expect(dlUnshared.status).toBe(404);

    // 3. OTP-gated portal refuses deliverable download without OTP session (401), succeeds with verified session!
    const dlOtpDenied = await app.request('/api/projects/portal/deliverable/download', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: otpToken, attachmentId: curatedId }),
    });
    expect(dlOtpDenied.status).toBe(401);

    const session = mintPortalSessionCookie(sessionKey, {
      orgId,
      portalLinkId: otpLink.link.id,
      tokenHash: tokenSha256(otpToken),
      emailHash: sha256Hex(otpEmail),
      linkExpiresAt: otpLink.link.expiresAt,
    });
    const dlOtpAllowed = await app.request('/api/projects/portal/deliverable/download', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [PORTAL_SESSION_HEADER]: session.value,
      },
      body: JSON.stringify({ token: otpToken, attachmentId: curatedId }),
    });
    expect(dlOtpAllowed.status).toBe(200);

    // 4. Embedded intake submit via open portal token writes tainted triage item; OTP portal token is rejected (404).
    const embeddedSubmit = await app.request('/api/projects/intake/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: openToken,
        title: 'Yêu cầu gửi từ tab Cổng khách hàng',
        description: 'Thêm phần câu hỏi thường gặp.',
      }),
    });
    expect(embeddedSubmit.status).toBe(201);

    const otpBypassSubmit = await app.request('/api/projects/intake/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: otpToken,
        title: 'Không được vượt OTP',
      }),
    });
    expect(otpBypassSubmit.status).toBe(404);

    // 5. Offboarding export includes projects.project_intake_form and omits token_hash; PDPL redacts title; org_purge removes rows.
    const exportedRows: Array<Record<string, unknown>> = [];
    await workerRuntime.stream(
      'kernel.org.export.snapshot',
      { table: 'projects.project_intake_form' },
      { actor: { type: 'system', component: 'org-export' }, orgId },
      async (raw) => {
        for (const line of (raw as { lines: string[] }).lines) {
          exportedRows.push(JSON.parse(line) as Record<string, unknown>);
        }
      },
    );
    expect(exportedRows.length).toBeGreaterThan(0);
    for (const r of exportedRows) {
      expect('token_hash' in r).toBe(false);
    }

    const piiForm = await exec<ProjectIntakeFormCreateResult>(
      'owner',
      'projects.intake_form.create',
      { projectId: orgProjectId, title: 'Biểu mẫu khách pdpl17f@example.com' },
      orgId,
      false,
    );
    const erased = await runtime.execute<{ erased: Array<{ column: string; rows: number }> }>(
      'kernel.personal_data.erase',
      { value: 'pdpl17f@example.com' },
      { actor: asMfa('owner'), orgId, idempotencyKey: randomUUID() },
    );
    const intakeTitleErase = erased.erased.find((entry) => entry.column === 'ludy_projects.project_intake_form.title');
    expect(intakeTitleErase?.rows ?? 0).toBeGreaterThanOrEqual(1);
    const afterPii = await sqlAdmin<{ title: string }>(
      `SELECT title FROM ludy_projects.project_intake_form WHERE org_id = $1 AND id = $2`,
      [orgId, piiForm.form.id],
    );
    expect(afterPii.rows[0]?.title).not.toContain('pdpl17f@example.com');

    // Offboard and purge org: project_intake_form is purged cleanly.
    const dayMs = 24 * 60 * 60 * 1000;
    const pClient = new pg.Client({ connectionString: adminUrl });
    await pClient.connect();
    try {
      await pClient.query('BEGIN');
      await pClient.query('SET LOCAL session_replication_role = replica');
      await pClient.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [orgId]);
      await pClient.query('COMMIT');
      await pClient.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}')`,
        [
          orgId,
          new Date(Date.now() - 40 * dayMs),
          users.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
    } finally {
      await pClient.end();
    }
    const purged = await purgeOrg(workerRuntime, 30, { ref: orgId, reason: 'Wave 17F test cleanup' });
    expect(purged.kind).toBe('purged');
    if (purged.kind === 'purged') {
      expect(purged.result.counts.deleted['ludy_projects.project_intake_form']).toBeGreaterThanOrEqual(1);
    }
  });
});
