// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 + HTTP edge business workflow tests for Wave 36A Slice 1 (#11031):
// External Subcontractor / Freelancer Work Orders Engine, Magic-Link Revision Lifecycle,
// Live Margin Roll-Up & Human-Approved Finance AP Accrual Bridge.
// Security invariants (public edge headers/404/magic-byte/rate-limit/download RBAC, private RLS,
// tainted=true CHECK, offboarding export, PDPL erasure, org_purge) live in
// apps/kernel/test/invariant/projects-work-order-security.db.test.ts.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  PROJECT_WORK_ORDER_PAGE_PREFIX,
  WORK_ORDER_TOKEN_HEADER,
  zProjectWorkOrderAcceptResult,
  zProjectWorkOrderCreateResult,
  zProjectWorkOrderGetResult,
  zProjectWorkOrderListResult,
  zProjectWorkOrderPublicSubmitResult,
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
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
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
  let appPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let rtNoFinance: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();

  type Person = { id: string; subject: string; email: string };
  let owner: Person;
  let adminUser: Person;
  let projectOwnerMember: Person;
  let plainMember: Person;
  let viewer: Person;

  let orgId = '';
  let projectId = '';
  let usdProjectId = '';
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
    const email = `${tag}-${randomUUID().slice(0, 8)}@example.test`;
    const id = await upsertIdentity(db, { issuer: ISSUER, subject, email, name: `User ${tag}` });
    return { id, subject, email };
  }

  function buildHttpApp() {
    const config = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
      PUBLIC_URL: 'http://localhost:8080/',
      TRUSTED_PROXY_HOPS: '1',
    });
    return createHttpApp({
      config,
      runtime: rt,
      store,
      authenticate: createAuthenticator(config, db),
      pool: appPool,
      aiEnabled: false,
      portalLimits: {
        workOrderViews: new RateLimiter({ perMinute: 1000 }),
        workOrderTokenViews: new RateLimiter({ perMinute: 1000 }),
        workOrderSubmits: new RateLimiter({ perMinute: 1000 }),
        workOrderTokenSubmits: new RateLimiter({ perMinute: 1000 }),
        workOrderUploads: new RateLimiter({ perMinute: 1000 }),
        workOrderTokenUploads: new RateLimiter({ perMinute: 1000 }),
      },
    });
  }

  async function postWorkOrderView(headerToken: string) {
    return app.request('/api/projects/work-order/view', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [WORK_ORDER_TOKEN_HEADER]: headerToken,
      },
      body: JSON.stringify({}),
    });
  }

  async function postWorkOrderSubmit(headerToken: string, body: Record<string, unknown>) {
    return app.request('/api/projects/work-order/submit', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [WORK_ORDER_TOKEN_HEADER]: headerToken,
      },
      body: JSON.stringify(body),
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

    appPool = createPool({ connectionString: appUrl, max: 6 });
    db = createDb(appPool);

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
    rtNoFinance = new Runtime(db, {
      manifests: TEST_MANIFESTS.filter((t) => t !== financeManifest.tables),
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.w36a.test' }), ...projectsQueries],
    });

    owner = await createPerson('owner');
    adminUser = await createPerson('admin');
    projectOwnerMember = await createPerson('proj-owner');
    plainMember = await createPerson('member');
    viewer = await createPerson('viewer');

    const createdOrg = await createOrg(rt, asUser(owner), 'Cong ty Agency Wave 36A');
    orgId = createdOrg.orgId;

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES
          ($1, $2, 'admin'),
          ($1, $3, 'member'),
          ($1, $4, 'member'),
          ($1, $5, 'viewer')`,
        [orgId, adminUser.id, projectOwnerMember.id, plainMember.id, viewer.id],
      );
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

    app = buildHttpApp();
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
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

  it('supports work order CRUD, noIdempotency enforcement, SHA-256 token storage, rotate/revoke/cancel, currency lock, archive auto-revoke, and manager-only RBAC', async () => {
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
        vendorContact: 'minh@example.com',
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

    // While a non-cancelled work order exists on the project, changing project budgetCurrency is blocked 409.
    await expectErrorCode(
      rt.execute(
        'projects.project.update',
        { projectId, budgetCurrency: 'USD' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PROJECT_EXPENSE_CURRENCY_MISMATCH',
    );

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
    expect((await postWorkOrderView(token1)).status).toBe(200);

    const rotated2 = await rt.execute<ProjectWorkOrderRotateLinkResult>(
      'projects.work_order.rotate_link',
      { projectId, workOrderId: draftCreated.workOrder.id },
      { actor: asUser(owner), orgId },
    );
    const token2 = extractToken(rotated2.magicUrl);
    expect(token2).not.toBe(token1);

    expect((await postWorkOrderView(token1)).status).toBe(404);
    expect((await postWorkOrderView(token2)).status).toBe(200);

    // Revoking link kills token2 immediately.
    const revoked = await rt.execute<ProjectWorkOrderMutateResult>(
      'projects.work_order.revoke_link',
      { projectId, workOrderId: draftCreated.workOrder.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(revoked.workOrder.hasActiveLink).toBe(false);
    expect((await postWorkOrderView(token2)).status).toBe(404);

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
    expect((await postWorkOrderView(archTok)).status).toBe(200);

    await rt.execute(
      'projects.project.archive',
      { projectId: archivedProjectId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect((await postWorkOrderView(archTok)).status).toBe(404);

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

  it('supports multi-round revision workflow and schema-valid payloads above 16 KiB over /api/projects/work-order/submit', async () => {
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

    // Payload > 16 KiB (schema-valid: 10 links + 3900-char Vietnamese note) succeeds under 64 KiB body limit.
    const bigNote = 'Ban giao chi tiet san pham thiet ke. '.repeat(100);
    const tenLinks = Array.from({ length: 10 }, (_, idx) => ({
      label: `Deliverable link ${idx + 1}`,
      url: `https://example.test/deliverables/${idx + 1}/${'a'.repeat(1500)}`,
    }));
    const submit1Res = await postWorkOrderSubmit(token, {
      claimedAmount: '4000000',
      deliveryNote: bigNote,
      deliverableLinks: tenLinks,
      invoiceRef: 'HD-FL-BIG-001',
      submitterName: 'Tran Thiet Ke',
    });
    expect(submit1Res.status).toBe(201);
    const submit1Body = await submit1Res.json();
    expect(zProjectWorkOrderPublicSubmitResult.safeParse(submit1Body).success).toBe(true);
    expect(submit1Body.workOrderStatus).toBe('submitted');
    expect(submit1Body.submission.roundNo).toBe(1);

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

    const submit2Res = await postWorkOrderSubmit(token, {
      claimedAmount: '4200000',
      deliveryNote: 'Da chinh mau chu va xuat lai file',
      submitterName: 'Tran Thiet Ke',
    });
    expect(submit2Res.status).toBe(201);
    const submit2Body = await submit2Res.json();
    expect(submit2Body.submission.roundNo).toBe(2);
  });

  it('atomically accepts work order into project_expense + live margin + Finance AP journal voucher proposal (Dr 154 + Dr 1331 / Cr 331), blocks linked expense mutation & handoff bypass, and approves into balanced ledger entry', async () => {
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

    const subRes = await postWorkOrderSubmit(token, {
      claimedAmount: '10000000',
      invoiceRef: 'TVC-2026-088',
      deliveryNote: 'Ban master 4K',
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
    expect((await postWorkOrderView(token)).status).toBe(404);

    // Double accept is refused 409.
    await expectErrorCode(
      rt.execute(
        'projects.work_order.accept',
        { projectId, workOrderId: woId },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PROJECT_WORK_ORDER_ALREADY_ACCEPTED',
    );

    // Linked project_expense has category='contractor', netAmount (deductible VAT excluded from project cost), and cannot be edited, deleted, proposed, or reset directly.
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

    // Live margin roll-up immediately reflects the accepted subcontractor contractor expense (10M / 20M budget = 50.0%).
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
    expect(expenseList.marginSummary.costBurnPct).toBe('50.0');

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
    await expectErrorCode(
      rt.execute(
        'projects.expense.propose_finance_voucher',
        { projectId, expenseId: accepted.expenseId, mode: 'journal_voucher', expenseAccount: '154' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PROJECT_EXPENSE_LINKED_WORK_ORDER',
    );
    await expectErrorCode(
      rt.execute(
        'projects.expense.reset_rejected_proposal',
        { projectId, expenseId: accepted.expenseId },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PROJECT_EXPENSE_LINKED_WORK_ORDER',
    );

    // Owner (second person with fresh MFA -> four-eyes) approves the Finance AP journal voucher proposal.
    await rt.execute(
      'kernel.proposal.approve',
      { id: accepted.financeProposalId, revision: 1, acceptFailedChecks: true },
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
    // 1) opted_out + individual >= 2,000,000 VND -> pitReminderRequired = true, and manual expense is still protected from generic finance handoff.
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
    await expectErrorCode(
      rt.execute(
        'projects.expense.propose_finance_voucher',
        { projectId, expenseId: accOptOut.expenseId, mode: 'journal_voucher', expenseAccount: '154' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PROJECT_EXPENSE_LINKED_WORK_ORDER',
    );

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
});
