// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 + HTTP edge integration tests for Wave 36A Slice 1 (#11031):
// External Subcontractor / Freelancer Work Orders Engine, Zero-Login Magic-Link Submission,
// Live Margin Roll-Up & Human-Approved Finance AP Accrual Bridge.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  PROJECT_WORK_ORDER_MAX_ATTACHMENT_BYTES,
  PROJECT_WORK_ORDER_PAGE_PREFIX,
  WORK_ORDER_TOKEN_HEADER,
  zProjectWorkOrderAcceptResult,
  zProjectWorkOrderCreateResult,
  zProjectWorkOrderGetResult,
  zProjectWorkOrderListResult,
  zProjectWorkOrderPublicAttachmentResult,
  zProjectWorkOrderPublicSubmitResult,
  zProjectWorkOrderPublicViewResult,
  type ProjectWorkOrderAcceptResult,
  type ProjectWorkOrderCreateResult,
  type ProjectWorkOrderGetResult,
  type ProjectWorkOrderListResult,
  type ProjectWorkOrderMutateResult,
  type ProjectWorkOrderRotateLinkResult,
} from '@ludy/kernel-contract';
import {
  contentGeneration,
  DomainError,
  Runtime,
  sha256Hex,
  type BlobStore,
  type UserActor,
} from '@ludy/kernel-runtime';
import { financeCommands, financeManifest, financeQueries } from '@ludy/mod-finance';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { newExtensionToken } from '../src/auth-extension.ts';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { PROJECT_ATTACHMENT_CSP } from '../src/project-attachments.ts';
import { RateLimiter } from '../src/rate-limit.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SECRET = 'test-only-jwt-secret-wave36a-s1-work-orders-0123456789';
const ISSUER = 'https://issuer.wave36a.test';

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return contentGeneration(sha256Hex(bytes));
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new Error(`missing blob ${key}`);
    return b;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

const enc = new TextEncoder();
const PDF_BYTES = enc.encode('%PDF-1.4\n% Wave 36A Work Order Deliverable\n%%EOF\n');
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
]);
const JPEG_BYTES = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x1a, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);
const ZIP_BYTES = new Uint8Array([
  0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, ...enc.encode('assets/final-logo.svg'),
]);
const HTML_BYTES = enc.encode('<!DOCTYPE html><html><body><script>alert(1)</script></body></html>');
const SVG_BYTES = enc.encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const ELF_BYTES = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);

const tokenSha256 = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');

function extractToken(magicUrl: string | null): string {
  expect(magicUrl).toBeTruthy();
  expect(magicUrl!.startsWith(PROJECT_WORK_ORDER_PAGE_PREFIX)).toBe(true);
  const token = magicUrl!.slice(PROJECT_WORK_ORDER_PAGE_PREFIX.length);
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  return token;
}

function vnToday(): string {
  const vnMs = Date.now() + 7 * 60 * 60 * 1000;
  const d = new Date(vnMs);
  return `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

async function expectErrorCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
    expect.fail(`expected rejection with code ${code}`);
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe(code);
  }
}

suite('Wave 36A Slice 1: External Subcontractor / Freelancer Work Orders Engine (#11031)', () => {
  const dbName = `ludy_test_w36a_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let rtUnentitled: Runtime;
  let rtNoFinance: Runtime;
  let workerRt: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();

  type Person = { id: string; subject: string; email: string };
  let owner: Person;
  let adminUser: Person;
  let projectOwnerMember: Person;
  let plainMember: Person;
  let viewer: Person;
  let outsider: Person;
  let otherOrgOwner: Person;

  let orgId = '';
  let orgSlug = '';
  let otherOrgId = '';
  let otherOrgSlug = '';
  let projectId = '';
  let usdProjectId = '';
  let privateProjectId = '';
  let archivedProjectId = '';
  let taskId = '';
  let milestoneId = '';

  const asUser = (who: Person): UserActor => ({
    type: 'user',
    userId: who.id,
    aal: 'aal1',
    sessionId: randomUUID(),
  });
  const asMfa = (who: Person): UserActor => ({
    type: 'user',
    userId: who.id,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function createPerson(tag: string): Promise<Person> {
    const subject = randomUUID();
    const email = `${tag}-${randomUUID().slice(0, 8)}@w36a.test`;
    const id = await upsertIdentity(db, { issuer: ISSUER, subject, email, name: `User ${tag}` });
    return { id, subject, email };
  }

  const signToken = (who: Person) =>
    new SignJWT({
      role: 'authenticated',
      email: who.email,
      session_id: randomUUID(),
      aal: 'aal1',
      is_anonymous: false,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(enc.encode(SECRET));

  const authHeaders = async (slug: string, who: Person) => ({
    authorization: `Bearer ${await signToken(who)}`,
    'x-ludy-org': slug,
  });

  function buildHttpApp(over?: {
    workOrderViewsPerMin?: number;
    workOrderTokenViewsPerMin?: number;
    workOrderSubmitsPerMin?: number;
    workOrderTokenSubmitsPerMin?: number;
    workOrderUploadsPerMin?: number;
    workOrderTokenUploadsPerMin?: number;
    corsAllowedOrigins?: string;
    targetStore?: BlobStore;
    targetRuntime?: Runtime;
  }) {
    const config = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
      PUBLIC_URL: 'http://localhost:8080/',
      TRUSTED_PROXY_HOPS: '1',
      ...(over?.corsAllowedOrigins ? { CORS_ALLOWED_ORIGINS: over.corsAllowedOrigins } : {}),
    });
    return createHttpApp({
      config,
      runtime: over?.targetRuntime ?? rt,
      store: over?.targetStore ?? store,
      authenticate: createAuthenticator(config, db),
      pool: appPool,
      aiEnabled: false,
      portalLimits: {
        workOrderViews: new RateLimiter({ perMinute: over?.workOrderViewsPerMin ?? 1000 }),
        workOrderTokenViews: new RateLimiter({ perMinute: over?.workOrderTokenViewsPerMin ?? 1000 }),
        workOrderSubmits: new RateLimiter({ perMinute: over?.workOrderSubmitsPerMin ?? 1000 }),
        workOrderTokenSubmits: new RateLimiter({
          perMinute: over?.workOrderTokenSubmitsPerMin ?? 1000,
        }),
        workOrderUploads: new RateLimiter({ perMinute: over?.workOrderUploadsPerMin ?? 1000 }),
        workOrderTokenUploads: new RateLimiter({
          perMinute: over?.workOrderTokenUploadsPerMin ?? 1000,
        }),
      },
    });
  }

  async function postWorkOrderView(
    targetApp: ReturnType<typeof createHttpApp>,
    params: {
      headerToken?: string;
      bodyToken?: string;
      body?: Record<string, unknown>;
      query?: string;
      ip?: string;
    },
  ) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (params.headerToken !== undefined) headers[WORK_ORDER_TOKEN_HEADER] = params.headerToken;
    if (params.ip !== undefined) headers['x-forwarded-for'] = params.ip;
    const payload =
      params.body !== undefined
        ? params.body
        : params.bodyToken !== undefined
          ? { token: params.bodyToken }
          : {};
    return targetApp.request(`/api/projects/work-order/view${params.query ?? ''}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
  }

  async function postWorkOrderAttachment(
    targetApp: ReturnType<typeof createHttpApp>,
    params: {
      token?: string;
      headerToken?: string;
      omitHeader?: boolean;
      bytes?: Uint8Array;
      extraFileBytes?: Uint8Array;
      filename?: string;
      mimeType?: string;
      query?: string;
      ip?: string;
    },
  ) {
    const form = new FormData();
    if (params.bytes !== undefined) {
      form.append(
        'file',
        new Blob([new Uint8Array(params.bytes)], {
          type: params.mimeType ?? 'application/octet-stream',
        }),
        params.filename ?? 'deliverable.pdf',
      );
    }
    if (params.extraFileBytes !== undefined) {
      form.append(
        'file',
        new Blob([new Uint8Array(params.extraFileBytes)], { type: 'application/pdf' }),
        'extra.pdf',
      );
    }
    const headers: Record<string, string> = {};
    const effectiveHeaderToken = params.omitHeader ? undefined : (params.headerToken ?? params.token);
    if (effectiveHeaderToken !== undefined) headers[WORK_ORDER_TOKEN_HEADER] = effectiveHeaderToken;
    if (params.ip !== undefined) headers['x-forwarded-for'] = params.ip;
    return targetApp.request(`/api/projects/work-order/attachment${params.query ?? ''}`, {
      method: 'POST',
      headers,
      body: form,
    });
  }

  async function postWorkOrderSubmit(
    targetApp: ReturnType<typeof createHttpApp>,
    params: {
      headerToken?: string;
      body: Record<string, unknown>;
      query?: string;
      ip?: string;
    },
  ) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (params.headerToken !== undefined) headers[WORK_ORDER_TOKEN_HEADER] = params.headerToken;
    if (params.ip !== undefined) headers['x-forwarded-for'] = params.ip;
    return targetApp.request(`/api/projects/work-order/submit${params.query ?? ''}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(params.body),
    });
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN as string });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const asRole = (role: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = role;
      u.password = pw;
      return u.toString();
    };
    appUrl = asRole('ludy_app', 'test-app-pw');
    workerUrl = asRole('ludy_worker', 'test-worker-pw');

    appPool = createPool({ connectionString: appUrl, max: 6 });
    workerPool = createPool({ connectionString: workerUrl, max: 4 });
    db = createDb(appPool);
    workerDb = createDb(workerPool);

    const shippedFull = ['kernel', 'projects', 'finance'] as const;
    rt = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      stepUp: 'required',
      entitlements: async () => ['full'],
    }).register({
      commands: [...buildKernelCommands({ shippedModules: shippedFull }), ...financeCommands, ...projectsCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: 'in.w36a.test',
          apps: { shipped: shippedFull, deployment: shippedFull, entitlements: async () => ['full'] },
        }),
        ...financeQueries,
        ...projectsQueries,
      ],
    });
    rtUnentitled = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      stepUp: 'required',
      entitlements: async () => [],
    }).register({
      commands: [...buildKernelCommands({ shippedModules: shippedFull }), ...financeCommands, ...projectsCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: 'in.w36a.test',
          apps: { shipped: shippedFull, deployment: shippedFull, entitlements: async () => [] },
        }),
        ...financeQueries,
        ...projectsQueries,
      ],
    });
    rtNoFinance = new Runtime(db, {
      manifests: TEST_MANIFESTS.filter((t) => t !== financeManifest.tables),
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.w36a.test' }), ...projectsQueries],
    });
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, orgPurgeCommand({ store }), ...financeCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.w36a.test' }), ...financeQueries, ...projectsQueries],
    });

    owner = await createPerson('owner');
    adminUser = await createPerson('admin');
    projectOwnerMember = await createPerson('proj-owner');
    plainMember = await createPerson('member');
    viewer = await createPerson('viewer');
    outsider = await createPerson('outsider');
    otherOrgOwner = await createPerson('other-owner');

    const createdOrg = await createOrg(rt, asUser(owner), 'Cong ty Agency Wave 36A');
    orgId = createdOrg.orgId;
    const createdOtherOrg = await createOrg(rt, asUser(otherOrgOwner), 'Cong ty Khac 36A');
    otherOrgId = createdOtherOrg.orgId;

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES
          ($1, $2, 'admin'),
          ($1, $3, 'member'),
          ($1, $4, 'member'),
          ($1, $5, 'viewer'),
          ($1, $6, 'member')`,
        [orgId, adminUser.id, projectOwnerMember.id, plainMember.id, viewer.id, outsider.id],
      );
      const r1 = await c.query<{ slug: string }>(
        'SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1',
        [orgId],
      );
      const r2 = await c.query<{ slug: string }>(
        'SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1',
        [otherOrgId],
      );
      orgSlug = r1.rows[0]!.slug;
      otherOrgSlug = r2.rows[0]!.slug;
    });

    projectId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        {
          name: 'Website Rebrand 2026',
          visibility: 'org',
          budgetAmount: '20000000',
          budgetCurrency: 'VND',
          ownerUserId: projectOwnerMember.id,
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;

    usdProjectId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        {
          name: 'Global SaaS Localization',
          visibility: 'org',
          budgetAmount: '5000',
          budgetCurrency: 'USD',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;

    privateProjectId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        {
          name: 'Du An Bi Mat M&A',
          visibility: 'private',
          budgetAmount: '50000000',
          budgetCurrency: 'VND',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;

    archivedProjectId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        {
          name: 'Du An Sap Luu Tru',
          visibility: 'org',
          budgetAmount: '10000000',
          budgetCurrency: 'VND',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;

    taskId = (
      await rt.execute<{ taskId: string }>(
        'projects.task.create',
        { projectId, title: 'Thiet ke Landing Page', assigneePositionId: null },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).taskId;

    milestoneId = (
      await rt.execute<{ milestone: { id: string } }>(
        'projects.milestone.create',
        { projectId, name: 'Giai doan 1 - UI Kit' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).milestone.id;

    app = buildHttpApp({ corsAllowedOrigins: 'https://app.ludy.vn' });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await root.end();
    }
  });

  it('supports work order CRUD, noIdempotency enforcement, SHA-256 token storage, rotate/revoke/cancel, archive auto-revoke, and manager-only RBAC', async () => {
    // Passing idempotencyKey to create (noIdempotency: true) is refused.
    await expectErrorCode(
      rt.execute(
        'projects.work_order.create',
        {
          projectId,
          vendorName: 'Nguyen Van Design',
          vendorKind: 'person',
          title: 'Bo icon',
          agreedAmount: '3000000',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'IDEMPOTENCY_UNSUPPORTED',
    );

    // Plain member and viewer are denied 403 on create & list.
    await expectErrorCode(
      rt.execute(
        'projects.work_order.create',
        {
          projectId,
          vendorName: 'Blocked Vendor',
          vendorKind: 'person',
          title: 'Khong duoc tao',
          agreedAmount: '1000000',
        },
        { actor: asUser(plainMember), orgId },
      ),
      'FORBIDDEN',
    );
    await expectErrorCode(
      rt.query('projects.work_order.list', { projectId }, { actor: asUser(viewer), orgId }),
      'FORBIDDEN',
    );

    // Currency mismatch against project budget currency is refused 422.
    await expectErrorCode(
      rt.execute(
        'projects.work_order.create',
        {
          projectId,
          vendorName: 'USD Freelancer',
          vendorKind: 'person',
          title: 'Wrong Currency',
          agreedAmount: '500',
          currency: 'USD',
        },
        { actor: asUser(owner), orgId },
      ),
      'PROJECT_WORK_ORDER_CURRENCY_MISMATCH',
    );

    // Project owner (member role who owns project) can create draft work order (no magic link).
    const draftCreated = await rt.execute<ProjectWorkOrderCreateResult>(
      'projects.work_order.create',
      {
        projectId,
        taskId,
        milestoneId,
        vendorName: 'Le Minh Copywriter',
        vendorKind: 'person',
        vendorContact: 'minh@freelance.vn',
        title: 'Viet noi dung 5 trang dich vu',
        scopeMd: '- 5 trang chinh\n- Chuan SEO tieng Viet',
        agreedAmount: '1800000',
        currency: 'VND',
        vatRate: 'KCT',
        dueOn: vnToday(),
        asDraft: true,
      },
      { actor: asUser(projectOwnerMember), orgId },
    );
    expect(zProjectWorkOrderCreateResult.safeParse(draftCreated).success).toBe(true);
    expect(draftCreated.magicUrl).toBeNull();
    expect(draftCreated.workOrder.status).toBe('draft');
    expect(draftCreated.workOrder.hasActiveLink).toBe(false);
    expect(draftCreated.workOrder.pitReminderRequired).toBe(false);

    // Draft cannot be accepted before issuing.
    await expectErrorCode(
      rt.execute(
        'projects.work_order.accept',
        { projectId, workOrderId: draftCreated.workOrder.id },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PROJECT_WORK_ORDER_NOT_ACCEPTABLE',
    );

    // Update draft fields and rotate_link to issue active link (transitions draft -> sent).
    const updatedDraft = await rt.execute<ProjectWorkOrderMutateResult>(
      'projects.work_order.update',
      {
        projectId,
        workOrderId: draftCreated.workOrder.id,
        agreedAmount: '2500000',
        title: 'Viet noi dung 5 trang + blog',
      },
      { actor: asUser(projectOwnerMember), orgId, idempotencyKey: randomUUID() },
    );
    expect(updatedDraft.workOrder.agreedAmount).toBe('2500000.0000');
    expect(updatedDraft.workOrder.pitReminderRequired).toBe(true);

    // Passing idempotencyKey to rotate_link is refused.
    await expectErrorCode(
      rt.execute(
        'projects.work_order.rotate_link',
        { projectId, workOrderId: draftCreated.workOrder.id },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'IDEMPOTENCY_UNSUPPORTED',
    );

    const rotated1 = await rt.execute<ProjectWorkOrderRotateLinkResult>(
      'projects.work_order.rotate_link',
      { projectId, workOrderId: draftCreated.workOrder.id, linkTtlDays: 14 },
      { actor: asUser(owner), orgId },
    );
    const token1 = extractToken(rotated1.magicUrl);
    expect(rotated1.workOrder.status).toBe('sent');
    expect(rotated1.workOrder.hasActiveLink).toBe(true);

    // Database stores ONLY SHA-256 hex digest, never the raw token.
    const storedHash1 = await admin(async (c) => {
      const r = await c.query<{ token_hash: string | null }>(
        'SELECT token_hash FROM ludy_projects.project_work_order WHERE org_id = $1 AND id = $2',
        [orgId, draftCreated.workOrder.id],
      );
      return r.rows[0]!.token_hash;
    });
    expect(storedHash1).toBe(tokenSha256(token1));
    expect(storedHash1).not.toBe(token1);

    // Token1 opens public view; rotating invalidates token1 immediately.
    const view1 = await postWorkOrderView(app, { headerToken: token1 });
    expect(view1.status).toBe(200);

    const rotated2 = await rt.execute<ProjectWorkOrderRotateLinkResult>(
      'projects.work_order.rotate_link',
      { projectId, workOrderId: draftCreated.workOrder.id },
      { actor: asUser(owner), orgId },
    );
    const token2 = extractToken(rotated2.magicUrl);
    expect(token2).not.toBe(token1);

    expect((await postWorkOrderView(app, { headerToken: token1 })).status).toBe(404);
    expect((await postWorkOrderView(app, { headerToken: token2 })).status).toBe(200);

    // Revoking link kills token2 immediately.
    const revoked = await rt.execute<ProjectWorkOrderMutateResult>(
      'projects.work_order.revoke_link',
      { projectId, workOrderId: draftCreated.workOrder.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(revoked.workOrder.hasActiveLink).toBe(false);
    expect((await postWorkOrderView(app, { headerToken: token2 })).status).toBe(404);

    // Cancel locks further updates and rotations.
    const cancelled = await rt.execute<ProjectWorkOrderMutateResult>(
      'projects.work_order.cancel',
      { projectId, workOrderId: draftCreated.workOrder.id, reason: 'Doi pham vi' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(cancelled.workOrder.status).toBe('cancelled');
    await expectErrorCode(
      rt.execute(
        'projects.work_order.update',
        { projectId, workOrderId: draftCreated.workOrder.id, title: 'Sua lai' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PROJECT_WORK_ORDER_LOCKED',
    );
    await expectErrorCode(
      rt.execute(
        'projects.work_order.rotate_link',
        { projectId, workOrderId: draftCreated.workOrder.id },
        { actor: asUser(owner), orgId },
      ),
      'PROJECT_WORK_ORDER_LOCKED',
    );

    // Removing the linked task and deleting the linked milestone cleanly NULL-out FKs under #1710 writes.
    await rt.execute(
      'projects.task.remove',
      { projectId, taskId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'projects.milestone.delete',
      { projectId, milestoneId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const afterUnlink = await rt.query<ProjectWorkOrderGetResult>(
      'projects.work_order.get',
      { projectId, workOrderId: draftCreated.workOrder.id },
      { actor: asUser(owner), orgId },
    );
    expect(afterUnlink.workOrder.taskId).toBeNull();
    expect(afterUnlink.workOrder.milestoneId).toBeNull();

    // Archiving a project auto-revokes any live work-order magic links.
    const archWo = await rt.execute<ProjectWorkOrderCreateResult>(
      'projects.work_order.create',
      {
        projectId: archivedProjectId,
        vendorName: 'Vendor Truoc Archive',
        vendorKind: 'person',
        title: 'Cong viec truoc khi luu tru',
        agreedAmount: '1500000',
      },
      { actor: asUser(owner), orgId },
    );
    const archTok = extractToken(archWo.magicUrl);
    expect((await postWorkOrderView(app, { headerToken: archTok })).status).toBe(200);

    await rt.execute(
      'projects.project.archive',
      { projectId: archivedProjectId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect((await postWorkOrderView(app, { headerToken: archTok })).status).toBe(404);

    // List summary returns accurate totals and respects status filter.
    const listed = await rt.query<ProjectWorkOrderListResult>(
      'projects.work_order.list',
      { projectId },
      { actor: asUser(owner), orgId },
    );
    expect(zProjectWorkOrderListResult.safeParse(listed).success).toBe(true);
    expect(listed.summary.totalCount).toBe(1);
    expect(listed.financeEnabled).toBe(true);
  });

  it('enforces public zero-login security headers, safe projection, CORS preflight, opaque 404 gates, magic-byte attachment allowlist, rollback, and authenticated download guards', async () => {
    const created = await rt.execute<ProjectWorkOrderCreateResult>(
      'projects.work_order.create',
      {
        projectId,
        vendorName: 'Tran Thiet Ke',
        vendorKind: 'person',
        title: 'Thiet ke 3 banner quang cao',
        scopeMd: 'Xuat file PDF va PNG do phan giai cao',
        agreedAmount: '4000000',
        currency: 'VND',
        vatRate: 'KCT',
      },
      { actor: asUser(owner), orgId },
    );
    const woId = created.workOrder.id;
    const token = extractToken(created.magicUrl);

    // Query token is rejected 400 (zero tokens in URL query strings).
    const queryRes = await postWorkOrderView(app, {
      headerToken: token,
      query: `?token=${token}`,
    });
    expect(queryRes.status).toBe(400);

    // Mismatched header and body tokens return uniform opaque 404.
    const mismatchRes = await postWorkOrderView(app, {
      headerToken: token,
      bodyToken: 'A'.repeat(43),
    });
    expect(mismatchRes.status).toBe(404);

    // Valid body-only view succeeds and sets all 5 security headers + safe projection.
    const viewRes = await postWorkOrderView(app, { bodyToken: token });
    expect(viewRes.status).toBe(200);
    expect(viewRes.headers.get('cache-control')).toBe('no-store');
    expect(viewRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(viewRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(viewRes.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(viewRes.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");

    const viewBody = await viewRes.json();
    expect(zProjectWorkOrderPublicViewResult.safeParse(viewBody).success).toBe(true);
    expect(viewBody.orgName).toBe('Cong ty Agency Wave 36A');
    expect(viewBody.projectName).toBe('Website Rebrand 2026');
    expect(viewBody.workOrder.canSubmit).toBe(true);
    expect('orgId' in viewBody).toBe(false);
    expect('tokenHash' in viewBody).toBe(false);
    expect('token_hash' in viewBody).toBe(false);
    expect('budgetAmount' in viewBody).toBe(false);
    expect('ipHash' in viewBody).toBe(false);

    // Split-origin CORS preflight allows x-work-order-token.
    const preflight = await app.request('/api/projects/work-order/attachment', {
      method: 'OPTIONS',
      headers: {
        origin: 'https://app.ludy.vn',
        'access-control-request-method': 'POST',
        'access-control-request-headers': WORK_ORDER_TOKEN_HEADER,
      },
    });
    expect(preflight.status).toBe(204);
    expect((preflight.headers.get('access-control-allow-headers') ?? '').toLowerCase()).toContain(
      WORK_ORDER_TOKEN_HEADER,
    );

    // Unentitled org (dedicated runtime avoiding 60s entitlement cache) -> opaque 404.
    const unentitledApp = buildHttpApp({ targetRuntime: rtUnentitled });
    expect((await postWorkOrderView(unentitledApp, { headerToken: token })).status).toBe(404);

    // Projects app switched off via kernel.org.set_app -> opaque 404.
    await rt.execute(
      'kernel.org.set_app',
      { module: 'projects', enabled: false },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );
    try {
      expect((await postWorkOrderView(app, { headerToken: token })).status).toBe(404);
    } finally {
      await rt.execute(
        'kernel.org.set_app',
        { module: 'projects', enabled: true },
        { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
      );
    }

    // Disabled creator -> opaque 404.
    await admin(async (c) => {
      await c.query('UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1', [
        owner.id,
      ]);
    });
    try {
      expect((await postWorkOrderView(app, { headerToken: token })).status).toBe(404);
    } finally {
      await admin(async (c) => {
        await c.query('UPDATE ludy_kernel.user_account SET disabled_at = NULL WHERE id = $1', [
          owner.id,
        ]);
      });
    }

    // Expired magic link -> opaque 404.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_projects.project_work_order SET link_expires_at = now() - interval '1 hour' WHERE org_id = $1 AND id = $2`,
        [orgId, woId],
      );
    });
    expect((await postWorkOrderView(app, { headerToken: token })).status).toBe(404);
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_projects.project_work_order SET link_expires_at = now() + interval '7 days' WHERE org_id = $1 AND id = $2`,
        [orgId, woId],
      );
    });

    // Spoofed HTML, SVG, and ELF files claiming application/pdf are rejected 415 with zero orphan blobs.
    const blobsBeforeBad = store.blobs.size;
    for (const [name, bytes] of [
      ['fake-html.pdf', HTML_BYTES],
      ['fake-svg.png', SVG_BYTES],
      ['fake-elf.pdf', ELF_BYTES],
    ] as const) {
      const badRes = await postWorkOrderAttachment(app, {
        token,
        bytes,
        filename: name,
        mimeType: 'application/pdf',
      });
      expect(badRes.status).toBe(415);
    }
    expect(store.blobs.size).toBe(blobsBeforeBad);

    // Multi-file upload rejected 413.
    const multiRes = await postWorkOrderAttachment(app, {
      token,
      bytes: PDF_BYTES,
      extraFileBytes: PNG_BYTES,
      filename: 'one.pdf',
    });
    expect(multiRes.status).toBe(413);

    // Oversize (> 10 MiB) rejected 413.
    const oversizeBytes = new Uint8Array(PROJECT_WORK_ORDER_MAX_ATTACHMENT_BYTES + 2048);
    oversizeBytes.set(PDF_BYTES, 0);
    const overRes = await postWorkOrderAttachment(app, {
      token,
      bytes: oversizeBytes,
      filename: 'huge.pdf',
    });
    expect(overRes.status).toBe(413);

    // Upload all 5 allowed magic-byte types (hits 5-file pending cap); 6th is rejected 422 with zero orphan blobs.
    const uploadedIds: string[] = [];
    for (const [name, bytes, expectedMime] of [
      ['final.pdf', PDF_BYTES, 'application/pdf'],
      ['preview.png', PNG_BYTES, 'image/png'],
      ['photo.jpg', JPEG_BYTES, 'image/jpeg'],
      ['hero.webp', WEBP_BYTES, 'image/webp'],
      ['source.zip', ZIP_BYTES, 'application/zip'],
    ] as const) {
      const upRes = await postWorkOrderAttachment(app, { token, bytes, filename: name });
      expect(upRes.status).toBe(201);
      const upBody = await upRes.json();
      expect(zProjectWorkOrderPublicAttachmentResult.safeParse(upBody).success).toBe(true);
      expect(upBody.attachment.contentType).toBe(expectedMime);
      uploadedIds.push(upBody.attachment.id);
    }
    expect(uploadedIds).toHaveLength(5);

    const blobsBeforeSixth = store.blobs.size;
    const sixthRes = await postWorkOrderAttachment(app, {
      token,
      bytes: PDF_BYTES,
      filename: 'sixth.pdf',
    });
    expect(sixthRes.status).toBe(422);
    expect(store.blobs.size).toBe(blobsBeforeSixth);

    // Authenticated manager download checks:
    const pdfAttId = uploadedIds[0]!;
    // Unauthenticated -> 401.
    expect((await app.request(`/api/projects/work-orders/attachments/${pdfAttId}`)).status).toBe(401);
    // Plain member / viewer -> 403.
    expect(
      (
        await app.request(`/api/projects/work-orders/attachments/${pdfAttId}`, {
          headers: await authHeaders(orgSlug, plainMember),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request(`/api/projects/work-orders/attachments/${pdfAttId}`, {
          headers: await authHeaders(orgSlug, viewer),
        })
      ).status,
    ).toBe(403);
    // Extension token -> 403.
    const extTok = newExtensionToken();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.extension_token (org_id, id, user_id, created_by, device_name, token_hash, scopes, expires_at)
         VALUES ($1, $2, $3, $3, 'Test Ext 36A', $4, ARRAY['meetings'], now() + interval '1 day')`,
        [orgId, randomUUID(), owner.id, extTok.hash],
      );
    });
    expect(
      (
        await app.request(`/api/projects/work-orders/attachments/${pdfAttId}`, {
          headers: { authorization: `Bearer ${extTok.value}`, 'x-ludy-org': orgSlug },
        })
      ).status,
    ).toBe(403);
    // Cross-org owner -> 404.
    expect(
      (
        await app.request(`/api/projects/work-orders/attachments/${pdfAttId}`, {
          headers: await authHeaders(otherOrgSlug, otherOrgOwner),
        })
      ).status,
    ).toBe(404);
    // Authorized owner -> 200 with strict download headers and exact bytes.
    const dlRes = await app.request(`/api/projects/work-orders/attachments/${pdfAttId}`, {
      headers: await authHeaders(orgSlug, owner),
    });
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get('content-disposition')).toContain('attachment;');
    expect(dlRes.headers.get('content-security-policy')).toBe(PROJECT_ATTACHMENT_CSP);
    expect(dlRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(dlRes.headers.get('cache-control')).toBe('private, no-store');
    expect(dlRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(new Uint8Array(await dlRes.arrayBuffer())).toEqual(PDF_BYTES);

    // Public submit rejects non-https deliverable URLs (javascript:, http://).
    for (const badUrl of ['javascript:alert(1)', 'http://insecure.example.com/file']) {
      const badSubmit = await postWorkOrderSubmit(app, {
        headerToken: token,
        body: {
          claimedAmount: '4000000',
          deliverableLinks: [{ label: 'Bad', url: badUrl }],
        },
      });
      expect(badSubmit.status).toBe(422);
    }

    // Valid round 1 submit links attachments, stores tainted=true, transitions sent -> submitted.
    const submit1Res = await postWorkOrderSubmit(app, {
      headerToken: token,
      body: {
        claimedAmount: '4000000',
        deliveryNote: 'Da hoan thanh 3 banner dung kich thuoc',
        deliverableLinks: [{ label: 'Figma Final', url: 'https://figma.com/file/abc123' }],
        bankInfo: {
          bankName: 'Vietcombank',
          accountNumber: '0123456789',
          accountHolder: 'TRAN THIET KE',
        },
        invoiceRef: 'HD-FL-001',
        submitterName: 'Tran Thiet Ke',
        attachmentIds: uploadedIds.slice(0, 2),
      },
    });
    expect(submit1Res.status).toBe(201);
    const submit1Body = await submit1Res.json();
    expect(zProjectWorkOrderPublicSubmitResult.safeParse(submit1Body).success).toBe(true);
    expect(submit1Body.workOrderStatus).toBe('submitted');
    expect(submit1Body.submission.roundNo).toBe(1);
    expect(submit1Body.linkedAttachmentIds).toHaveLength(2);

    // Public view after submit hides raw bank_info and sets workOrder.canSubmit=false.
    const viewAfterSub = await (await postWorkOrderView(app, { headerToken: token })).json();
    expect(zProjectWorkOrderPublicViewResult.safeParse(viewAfterSub).success).toBe(true);
    expect(viewAfterSub.workOrder.canSubmit).toBe(false);
    expect(viewAfterSub.submissions).toHaveLength(1);
    expect(viewAfterSub.submissions[0].roundNo).toBe(1);
    expect('bankInfo' in viewAfterSub.submissions[0]).toBe(false);
    expect('bank_info' in viewAfterSub.submissions[0]).toBe(false);

    // Second submit while already submitted returns 409 conflict.
    const dupSubmitRes = await postWorkOrderSubmit(app, {
      headerToken: token,
      body: { claimedAmount: '4000000' },
    });
    expect(dupSubmitRes.status).toBe(409);

    // Request revision marks round 1 revision_requested and unlocks round 2.
    const revRes = await rt.execute<ProjectWorkOrderMutateResult>(
      'projects.work_order.request_revision',
      {
        projectId,
        workOrderId: woId,
        decisionNote: 'Can chinh lai mau chu tren banner 2',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(revRes.workOrder.status).toBe('revision_requested');

    // Public submit rejects >4 decimal places (0.00001) cleanly with 422 instead of SQL 23514.
    const badDecimalRes = await postWorkOrderSubmit(app, {
      headerToken: token,
      body: { claimedAmount: '0.00001' },
    });
    expect(badDecimalRes.status).toBe(422);

    const submit2Res = await postWorkOrderSubmit(app, {
      headerToken: token,
      body: {
        claimedAmount: '4200000',
        deliveryNote: 'Da chinh mau chu va xuat lai file',
        submitterName: 'Tran Thiet Ke',
      },
    });
    expect(submit2Res.status).toBe(201);
    const submit2Body = await submit2Res.json();
    expect(submit2Body.submission.roundNo).toBe(2);

    // Omitting acceptedAmount when pending tainted claimedAmount (4.2M) differs from agreedAmount (4.0M) is refused 422.
    await expectErrorCode(
      rt.execute(
        'projects.work_order.accept',
        { projectId, workOrderId: woId, createFinancePayableProposal: false },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'VALIDATION',
    );

    // Tight per-token rate limit on submit returns 429 + retry-after.
    const tightApp = buildHttpApp({ workOrderSubmitsPerMin: 100, workOrderTokenSubmitsPerMin: 1 });
    const rl1 = await postWorkOrderSubmit(tightApp, {
      headerToken: token,
      body: { claimedAmount: '4200000' },
      ip: '198.51.100.88',
    });
    expect(rl1.status).not.toBe(429);
    const rl2 = await postWorkOrderSubmit(tightApp, {
      headerToken: token,
      body: { claimedAmount: '4200000' },
      ip: '198.51.100.88',
    });
    expect(rl2.status).toBe(429);
    expect(Number(rl2.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
  });

  it('atomically accepts work order into project_expense + live margin + Finance AP journal voucher proposal (Dr 154 + Dr 1331 / Cr 331), blocks linked expense mutation, and approves into balanced ledger entry', async () => {
    const created = await rt.execute<ProjectWorkOrderCreateResult>(
      'projects.work_order.create',
      {
        projectId,
        vendorName: 'Cong ty TNHH Studio Media',
        vendorKind: 'company',
        vendorTaxCode: '0312345678',
        title: 'Quay dung TVC 30 giay',
        agreedAmount: '10000000',
        currency: 'VND',
        vatRate: '10%',
      },
      { actor: asUser(owner), orgId },
    );
    const woId = created.workOrder.id;
    const token = extractToken(created.magicUrl);

    const subRes = await postWorkOrderSubmit(app, {
      headerToken: token,
      body: {
        claimedAmount: '10000000',
        invoiceRef: 'TVC-2026-088',
        deliveryNote: 'Ban master 4K',
      },
    });
    expect(subRes.status).toBe(201);

    // Accept with deductibleVat: true + createVendorPartyIfMissing: true.
    const accepted = await rt.execute<ProjectWorkOrderAcceptResult>(
      'projects.work_order.accept',
      {
        projectId,
        workOrderId: woId,
        deductibleVat: true,
        createVendorPartyIfMissing: true,
        createFinancePayableProposal: true,
        billable: true,
        decisionNote: 'Nghiem thu dat chuan phat song',
      },
      { actor: asUser(adminUser), orgId, idempotencyKey: randomUUID() },
    );
    expect(zProjectWorkOrderAcceptResult.safeParse(accepted).success).toBe(true);
    expect(accepted.netAmount).toBe('10000000.0000');
    expect(accepted.vatAmount).toBe('1000000.0000');
    expect(accepted.grossTotal).toBe('11000000.0000');
    expect(accepted.payableStatus).toBe('proposal_pending');
    expect(accepted.financeProposalId).toBeTruthy();
    expect(accepted.financeFallbackReason).toBeNull();
    expect(accepted.pitReminderRequired).toBe(false);
    expect(accepted.workOrder.status).toBe('accepted');
    expect(accepted.workOrder.vendorPartyId).toBeTruthy();
    expect(accepted.workOrder.expenseId).toBe(accepted.expenseId);
    expect(accepted.workOrder.hasActiveLink).toBe(false);

    // Magic link is revoked immediately upon acceptance.
    expect((await postWorkOrderView(app, { headerToken: token })).status).toBe(404);

    // Double accept is refused 409.
    await expectErrorCode(
      rt.execute(
        'projects.work_order.accept',
        { projectId, workOrderId: woId },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PROJECT_WORK_ORDER_ALREADY_ACCEPTED',
    );

    // Linked project_expense has category='contractor', netAmount (deductible VAT excluded from project cost), and cannot be edited or deleted directly.
    const expRow = await admin(async (c) => {
      const r = await c.query<{
        category: string;
        amount: string;
        voucher_handoff_status: string;
        finance_voucher_proposal_id: string | null;
      }>(
        `SELECT category, amount::text AS amount, voucher_handoff_status, finance_voucher_proposal_id
         FROM ludy_projects.project_expense WHERE org_id = $1 AND id = $2`,
        [orgId, accepted.expenseId],
      );
      return r.rows[0]!;
    });
    expect(expRow.category).toBe('contractor');
    expect(expRow.amount).toBe('10000000.0000');
    expect(expRow.voucher_handoff_status).toBe('proposed');
    expect(expRow.finance_voucher_proposal_id).toBe(accepted.financeProposalId);

    // Live margin roll-up immediately reflects the accepted subcontractor contractor expense (10M / 20M budget = 50%).
    const expenseList = await rt.query<{
      marginSummary: {
        expenseTotalAmount: string;
        totalActualCostAmount: string;
        grossMarginAmount: string | null;
        costBurnPct: string | null;
      };
    }>('projects.expense.list', { projectId }, { actor: asUser(owner), orgId });
    expect(expenseList.marginSummary.expenseTotalAmount).toBe('10000000.0000');
    expect(expenseList.marginSummary.totalActualCostAmount).toBe('10000000.0000');
    expect(expenseList.marginSummary.grossMarginAmount).toBe('10000000.0000');
    expect(expenseList.marginSummary.costBurnPct).toBe('50.00');

    await expectErrorCode(
      rt.execute(
        'projects.expense.update',
        { projectId, expenseId: accepted.expenseId, amount: '9000000' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PROJECT_EXPENSE_LINKED_WORK_ORDER',
    );
    await expectErrorCode(
      rt.execute(
        'projects.expense.delete',
        { projectId, expenseId: accepted.expenseId },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PROJECT_EXPENSE_LINKED_WORK_ORDER',
    );
    // Double-proposal via projects.expense.propose_finance_voucher is also blocked.
    await expectErrorCode(
      rt.execute(
        'projects.expense.propose_finance_voucher',
        { projectId, expenseId: accepted.expenseId, mode: 'journal_voucher', expenseAccount: '154' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PROJECT_EXPENSE_ALREADY_PROPOSED',
    );

    // Owner (second person with fresh MFA -> four-eyes) approves the Finance AP journal voucher proposal.
    await rt.execute(
      'kernel.proposal.approve',
      { proposalId: accepted.financeProposalId },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );

    // projects.work_order.get surfaces live financeProposalLive.status === 'executed'.
    const detail = await rt.query<ProjectWorkOrderGetResult>(
      'projects.work_order.get',
      { projectId, workOrderId: woId },
      { actor: asUser(owner), orgId },
    );
    expect(zProjectWorkOrderGetResult.safeParse(detail).success).toBe(true);
    expect(detail.workOrder.financeProposalLive?.status).toBe('executed');
    expect(detail.workOrder.submissions).toHaveLength(1);

    // Verify posted ledger entry is balanced (Dr 154 10M + Dr 1331 1M = Cr 331 11M with vendorPartyId).
    const journalLines = await admin(async (c) => {
      const r = await c.query<{
        account_code: string;
        party_id: string | null;
        debit: string;
        credit: string;
      }>(
        `SELECT jl.account_code, jl.party_id, trunc(jl.debit)::text AS debit, trunc(jl.credit)::text AS credit
         FROM ludy_finance.journal_line jl
         JOIN ludy_finance.journal_entry je ON je.org_id = jl.org_id AND je.id = jl.entry_id
         WHERE jl.org_id = $1 AND je.source_type = 'finance.journal_voucher'
         ORDER BY jl.account_code ASC`,
        [orgId],
      );
      return r.rows;
    });
    expect(journalLines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ account_code: '1331', debit: '1000000', credit: '0' }),
        expect.objectContaining({ account_code: '154', debit: '10000000', credit: '0' }),
        expect.objectContaining({
          account_code: '331',
          party_id: accepted.workOrder.vendorPartyId,
          debit: '0',
          credit: '11000000',
        }),
      ]),
    );
  });

  it('gracefully falls back to manual_recorded for opted_out, missing_vendor_party, non_vnd_currency, books_unsupported, and finance_inactive while flagging PIT reminder for individuals >= 2,000,000 VND', async () => {
    // 1) opted_out + individual >= 2,000,000 VND -> pitReminderRequired = true.
    const woOptOut = await rt.execute<ProjectWorkOrderCreateResult>(
      'projects.work_order.create',
      {
        projectId,
        vendorName: 'Nguyen Freelancer PIT',
        vendorKind: 'person',
        title: 'Thiet ke UI Mobile',
        agreedAmount: '2500000',
        currency: 'VND',
      },
      { actor: asUser(owner), orgId },
    );
    const accOptOut = await rt.execute<ProjectWorkOrderAcceptResult>(
      'projects.work_order.accept',
      { projectId, workOrderId: woOptOut.workOrder.id, createFinancePayableProposal: false },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(accOptOut.payableStatus).toBe('manual_recorded');
    expect(accOptOut.financeProposalId).toBeNull();
    expect(accOptOut.financeFallbackReason).toBe('opted_out');
    expect(accOptOut.pitReminderRequired).toBe(true);

    // 2) missing_vendor_party (createVendorPartyIfMissing: false, no vendorPartyId) + < 2,000,000 VND -> pitReminderRequired = false.
    const woNoParty = await rt.execute<ProjectWorkOrderCreateResult>(
      'projects.work_order.create',
      {
        projectId,
        vendorName: 'Tran CTV Nho',
        vendorKind: 'person',
        title: 'Chinh sua 2 anh',
        agreedAmount: '1500000',
        currency: 'VND',
      },
      { actor: asUser(owner), orgId },
    );
    const accNoParty = await rt.execute<ProjectWorkOrderAcceptResult>(
      'projects.work_order.accept',
      {
        projectId,
        workOrderId: woNoParty.workOrder.id,
        createFinancePayableProposal: true,
        createVendorPartyIfMissing: false,
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(accNoParty.payableStatus).toBe('manual_recorded');
    expect(accNoParty.financeFallbackReason).toBe('missing_vendor_party');
    expect(accNoParty.pitReminderRequired).toBe(false);

    // 3) non_vnd_currency (USD project).
    const woUsd = await rt.execute<ProjectWorkOrderCreateResult>(
      'projects.work_order.create',
      {
        projectId: usdProjectId,
        vendorName: 'Global Translator',
        vendorKind: 'person',
        title: 'Translate EN->JA',
        agreedAmount: '450.50',
        currency: 'USD',
      },
      { actor: asUser(owner), orgId },
    );
    const accUsd = await rt.execute<ProjectWorkOrderAcceptResult>(
      'projects.work_order.accept',
      { projectId: usdProjectId, workOrderId: woUsd.workOrder.id, createFinancePayableProposal: true },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(accUsd.payableStatus).toBe('manual_recorded');
    expect(accUsd.financeFallbackReason).toBe('non_vnd_currency');
    expect(accUsd.pitReminderRequired).toBe(false);

    // 4) books_unsupported (account not in chart, same UNKNOWN_ACCOUNT path as Household books lacking TK 154/331).
    const woUnsupported = await rt.execute<ProjectWorkOrderCreateResult>(
      'projects.work_order.create',
      {
        projectId,
        vendorName: 'Cong ty Test Books',
        vendorKind: 'company',
        title: 'Dich vu tu van',
        agreedAmount: '3000000',
        currency: 'VND',
      },
      { actor: asUser(owner), orgId },
    );
    const accUnsupported = await rt.execute<ProjectWorkOrderAcceptResult>(
      'projects.work_order.accept',
      {
        projectId,
        workOrderId: woUnsupported.workOrder.id,
        createFinancePayableProposal: true,
        createVendorPartyIfMissing: true,
        expenseAccount: '9999',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(accUnsupported.payableStatus).toBe('manual_recorded');
    expect(accUnsupported.financeProposalId).toBeNull();
    expect(accUnsupported.financeFallbackReason).toBe('books_unsupported');
    expect(accUnsupported.expenseId).toBeTruthy();

    // 5) finance_inactive (Runtime without Finance module).
    const woNoFin = await rtNoFinance.execute<ProjectWorkOrderCreateResult>(
      'projects.work_order.create',
      {
        projectId,
        vendorName: 'CTV Khong Finance',
        vendorKind: 'person',
        title: 'Viet bai PR',
        agreedAmount: '2000000',
        currency: 'VND',
      },
      { actor: asUser(owner), orgId },
    );
    const accNoFin = await rtNoFinance.execute<ProjectWorkOrderAcceptResult>(
      'projects.work_order.accept',
      { projectId, workOrderId: woNoFin.workOrder.id, createFinancePayableProposal: true },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(accNoFin.payableStatus).toBe('manual_recorded');
    expect(accNoFin.financeFallbackReason).toBe('finance_inactive');
    expect(accNoFin.pitReminderRequired).toBe(true);
  });

  it('enforces private project RLS, SQL tainted=true CHECK, offboarding export omission, PDPL erasure across all 3 tables, and ludy_kernel.org_purge blob key deletion', async () => {
    const pdplEmail = `pdpl-wo-${randomUUID().slice(0, 8)}@example.test`;
    const privCreated = await rt.execute<ProjectWorkOrderCreateResult>(
      'projects.work_order.create',
      {
        projectId: privateProjectId,
        vendorName: `Nha thau ${pdplEmail}`,
        vendorKind: 'person',
        vendorContact: pdplEmail,
        vendorTaxCode: '0319876543',
        title: `Lenh mat ${pdplEmail}`,
        scopeMd: `Pham vi bi mat cho ${pdplEmail}`,
        agreedAmount: '3500000',
        currency: 'VND',
      },
      { actor: asUser(owner), orgId },
    );
    const privWoId = privCreated.workOrder.id;
    const privToken = extractToken(privCreated.magicUrl);

    const privUp = await postWorkOrderAttachment(app, {
      token: privToken,
      bytes: PDF_BYTES,
      filename: `file ${pdplEmail}.pdf`,
    });
    expect(privUp.status).toBe(201);
    const privAttId = (await privUp.json()).attachment.id as string;

    const privSub = await postWorkOrderSubmit(app, {
      headerToken: privToken,
      body: {
        claimedAmount: '3500000',
        deliveryNote: `Ban giao boi ${pdplEmail}`,
        deliverableLinks: [{ label: `Link ${pdplEmail}`, url: `https://example.test/${pdplEmail}` }],
        bankInfo: {
          bankName: `VCB ${pdplEmail}`,
          accountNumber: '9988776655',
          accountHolder: `NGUYEN ${pdplEmail}`,
        },
        invoiceRef: `INV-${pdplEmail}`,
        submitterName: `Gui boi ${pdplEmail}`,
        attachmentIds: [privAttId],
      },
    });
    expect(privSub.status).toBe(201);
    const privSubId = (await privSub.json()).submission.id as string;

    await rt.execute(
      'projects.work_order.request_revision',
      {
        projectId: privateProjectId,
        workOrderId: privWoId,
        decisionNote: `Sua lai cho ${pdplEmail}`,
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    // Private project non-member outsider is denied on list, get, and attachment download.
    await expectErrorCode(
      rt.query(
        'projects.work_order.list',
        { projectId: privateProjectId },
        { actor: asUser(outsider), orgId },
      ),
      'PROJECT_NOT_FOUND',
    );
    await expectErrorCode(
      rt.query(
        'projects.work_order.get',
        { projectId: privateProjectId, workOrderId: privWoId },
        { actor: asUser(outsider), orgId },
      ),
      'PROJECT_NOT_FOUND',
    );
    expect(
      (
        await app.request(`/api/projects/work-orders/attachments/${privAttId}`, {
          headers: await authHeaders(orgSlug, outsider),
        })
      ).status,
    ).toBe(404);

    // SQL CHECK refuses tainted = false on both submission and attachment tables.
    await expect(
      admin((c) =>
        c.query(
          `UPDATE ludy_projects.project_work_order_submission SET tainted = false WHERE org_id = $1 AND id = $2`,
          [orgId, privSubId],
        ),
      ),
    ).rejects.toThrow(/tainted/i);
    await expect(
      admin((c) =>
        c.query(
          `UPDATE ludy_projects.project_work_order_attachment SET tainted = false WHERE org_id = $1 AND id = $2`,
          [orgId, privAttId],
        ),
      ),
    ).rejects.toThrow(/tainted/i);

    // Offboarding export includes all 3 tables and omits token_hash, ip_hash, and uploader_ip_hash.
    const exportTable = async (table: string) => {
      const rows: Array<Record<string, unknown>> = [];
      await workerRt.stream(
        'kernel.org.export.snapshot',
        { table },
        { actor: { type: 'system', component: 'org-export' }, orgId },
        async (raw) => {
          for (const line of (raw as { lines: string[] }).lines) {
            rows.push(JSON.parse(line) as Record<string, unknown>);
          }
        },
      );
      return rows;
    };
    const woExport = (await exportTable('projects.project_work_order')).find((r) => r.id === privWoId);
    expect(woExport).toBeDefined();
    expect('token_hash' in woExport!).toBe(false);

    const subExport = (await exportTable('projects.project_work_order_submission')).find(
      (r) => r.id === privSubId,
    );
    expect(subExport).toBeDefined();
    expect('ip_hash' in subExport!).toBe(false);

    const attExport = (await exportTable('projects.project_work_order_attachment')).find(
      (r) => r.id === privAttId,
    );
    expect(attExport).toBeDefined();
    expect('uploader_ip_hash' in attExport!).toBe(false);

    // PDPL erasure redacts all PII columns across all 3 tables.
    await rt.execute(
      'kernel.personal_data.erase',
      { value: pdplEmail },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );

    const erased = await admin(async (c) => {
      const wo = (
        await c.query<{
          vendor_name: string;
          vendor_contact: string | null;
          title: string;
          scope_md: string | null;
        }>(
          `SELECT vendor_name, vendor_contact, title, scope_md
           FROM ludy_projects.project_work_order WHERE org_id = $1 AND id = $2`,
          [orgId, privWoId],
        )
      ).rows[0]!;
      const sub = (
        await c.query<{
          delivery_note: string | null;
          deliverable_links: unknown;
          bank_info: unknown;
          invoice_ref: string | null;
          submitter_name: string | null;
          decision_note: string | null;
        }>(
          `SELECT delivery_note, deliverable_links, bank_info, invoice_ref, submitter_name, decision_note
           FROM ludy_projects.project_work_order_submission WHERE org_id = $1 AND id = $2`,
          [orgId, privSubId],
        )
      ).rows[0]!;
      const att = (
        await c.query<{ filename: string }>(
          `SELECT filename FROM ludy_projects.project_work_order_attachment WHERE org_id = $1 AND id = $2`,
          [orgId, privAttId],
        )
      ).rows[0]!;
      return { wo, sub, att };
    });
    expect(erased.wo.vendor_name).not.toContain(pdplEmail);
    expect(erased.wo.vendor_contact ?? '').not.toContain(pdplEmail);
    expect(erased.wo.title).not.toContain(pdplEmail);
    expect(erased.wo.scope_md ?? '').not.toContain(pdplEmail);
    expect(erased.sub.delivery_note ?? '').not.toContain(pdplEmail);
    expect(JSON.stringify(erased.sub.deliverable_links)).not.toContain(pdplEmail);
    expect(JSON.stringify(erased.sub.bank_info)).not.toContain(pdplEmail);
    expect(erased.sub.invoice_ref ?? '').not.toContain(pdplEmail);
    expect(erased.sub.submitter_name ?? '').not.toContain(pdplEmail);
    expect(erased.sub.decision_note ?? '').not.toContain(pdplEmail);
    expect(erased.att.filename).not.toContain(pdplEmail);

    // Org purge deletes all 3 work order tables cleanly and removes attachment blobs from BlobStore.
    const purgeOwner = await createPerson('purge-owner');
    const purgeOrgRes = await createOrg(rt, asUser(purgeOwner), 'Cong ty Purge 36A');
    const purgeProjId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Du an Purge 36A', visibility: 'org' },
        { actor: asUser(purgeOwner), orgId: purgeOrgRes.orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;
    const purgeWo = await rt.execute<ProjectWorkOrderCreateResult>(
      'projects.work_order.create',
      {
        projectId: purgeProjId,
        vendorName: 'Vendor Purge',
        vendorKind: 'person',
        title: 'Lenh Purge 36A',
        agreedAmount: '1000000',
      },
      { actor: asUser(purgeOwner), orgId: purgeOrgRes.orgId },
    );
    const purgeToken = extractToken(purgeWo.magicUrl);
    const purgeUp = await postWorkOrderAttachment(app, {
      token: purgeToken,
      bytes: PDF_BYTES,
      filename: 'purge-36a.pdf',
    });
    expect(purgeUp.status).toBe(201);
    const purgeAttId = (await purgeUp.json()).attachment.id as string;
    const purgeSub = await postWorkOrderSubmit(app, {
      headerToken: purgeToken,
      body: { claimedAmount: '1000000', attachmentIds: [purgeAttId] },
    });
    expect(purgeSub.status).toBe(201);

    const purgeBlobKey = await admin(async (c) => {
      const r = await c.query<{ storage_key: string }>(
        'SELECT storage_key FROM ludy_projects.project_work_order_attachment WHERE org_id = $1 AND id = $2',
        [purgeOrgRes.orgId, purgeAttId],
      );
      return r.rows[0]!.storage_key;
    });
    expect(store.blobs.has(purgeBlobKey)).toBe(true);

    const dayMs = 24 * 60 * 60 * 1000;
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [
        purgeOrgRes.orgId,
      ]);
      await c.query('COMMIT');
      for (const [command, actorType, actorId, daysAgo, detail] of [
        ['kernel.org.offboard', 'user', purgeOwner.id, 40, {}],
        ['kernel.org.export.record', 'system', null, 35, { format: 'crove.org-export.v2' }],
      ] as const) {
        await c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
           VALUES ($1, $2, $3, $4, $5, $6, 'ok', $7, $8)`,
          [
            purgeOrgRes.orgId,
            new Date(Date.now() - daysAgo * dayMs),
            actorType,
            actorId,
            command,
            randomUUID(),
            '0'.repeat(64),
            JSON.stringify(detail),
          ],
        );
      }
    });

    const purgeOutcome = await purgeOrg(workerRt, 30, {
      ref: purgeOrgRes.orgId,
      reason: 'Wave 36A purge test',
    });
    expect(purgeOutcome.kind).toBe('purged');
    expect(store.blobs.has(purgeBlobKey)).toBe(false);

    const remaining = await admin(async (c) => {
      const r = await c.query<{ wo: string; sub: string; att: string }>(
        `SELECT
           (SELECT count(*)::text FROM ludy_projects.project_work_order WHERE org_id = $1) AS wo,
           (SELECT count(*)::text FROM ludy_projects.project_work_order_submission WHERE org_id = $1) AS sub,
           (SELECT count(*)::text FROM ludy_projects.project_work_order_attachment WHERE org_id = $1) AS att`,
        [purgeOrgRes.orgId],
      );
      return r.rows[0]!;
    });
    expect(Number(remaining.wo)).toBe(0);
    expect(Number(remaining.sub)).toBe(0);
    expect(Number(remaining.att)).toBe(0);
  });
});
