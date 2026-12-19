// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 + HTTP edge integration tests for Wave 33B Slice 1 (#10401):
// Scope Change Orders Engine, Client Portal Decision RPC & Milestone Bridge.
// Covers:
//  - Full CRUD & lifecycle (create, update draft-only, send_to_portal, cancel, sequential CO-001/CO-002)
//  - Explicit human-approved apply with decimal.js budget/hours deltas, schedule shift, negative/schedule 422 guards,
//    and Wave 28A billable milestone creation
//  - portal_link_open_v2 changeOrders projection (draft/cancelled excluded, internal fields omitted, v1 untouched)
//  - POST /api/projects/portal/change-order/decide (x-portal-token header only, opaque 404, 409 double-decide,
//    optional OTP + HMAC decided_by_email_hash, per-IP & per-token-hash 429 rate limits, zero project mutation)
//  - Internal & eSign decisions (private project 422, sign module OFF 404, invalid envelope 422, valid envelope OK)
//  - RBAC, non-manager amountDelta/totals redaction, private-project & cross-org isolation, agent zero-access, template guard
//  - SQL tainted=true CHECK, portal_link ON DELETE SET NULL preservation
//  - PDPL erasure, offboarding export omitting decided_by_email_hash, and ludy_kernel.org_purge
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  PORTAL_SESSION_HEADER,
  PORTAL_TOKEN_HEADER,
  type ProjectChangeOrderApplyResult,
  type ProjectChangeOrderGetResult,
  type ProjectChangeOrderListResult,
  type ProjectChangeOrderMutateResult,
  type ProjectMilestonesListResult,
  type ProjectPortalLinkMutateResult,
  type ProjectPortalPublicView,
} from '@ludy/kernel-contract';
import { contentGeneration, DomainError, Runtime, sha256Hex, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import type { MailProvider, OutboundMail } from '@ludy/mail';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { signCommands, signQueries } from '@ludy/mod-sign';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { runMailJob } from '../src/mail-queue.ts';
import { MAIL_TEMPLATES } from '../src/mail-templates.ts';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { portalView, portalViewLegacyV1 } from '../src/projects-portal.ts';
import { RateLimiter } from '../src/rate-limit.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SECRET = 'test-only-jwt-secret-wave33b-s1-change-orders-0123456789';
const ISSUER = 'https://issuer.wave33b.test';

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

async function expectErrorCode(promise: Promise<unknown>, code: string, status?: number): Promise<void> {
  try {
    await promise;
    expect.fail(`expected rejection with code ${code}`);
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe(code);
    if (status !== undefined) {
      expect((err as DomainError).status).toBe(status);
    }
  }
}

suite('Wave 33B Slice 1: Scope Change Orders Engine, Client Portal Decision RPC & Milestone Bridge (#10401)', () => {
  const dbName = `ludy_test_w33b_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let rtNoSign: Runtime;
  let workerRt: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();

  type Person = { id: string; subject: string; email: string };
  let owner: Person;
  let member: Person;
  let viewer: Person;
  let outsider: Person;
  let otherOrgOwner: Person;

  let orgId = '';
  let otherOrgId = '';
  let projectId = '';
  let privateProjectId = '';

  const asUser = (who: Person): UserActor => ({ type: 'user', userId: who.id, aal: 'aal1', sessionId: randomUUID() });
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
    const email = `${tag}-${randomUUID().slice(0, 8)}@w33b.test`;
    const id = await upsertIdentity(db, { issuer: ISSUER, subject, email, name: `User ${tag}` });
    return { id, subject, email };
  }

  async function createPortalLink(input: {
    targetOrgId?: string;
    actor?: Person;
    projectId: string;
    label: string;
    allowedEmails?: string[];
  }) {
    const token = randomBytes(32).toString('base64url');
    const created = await rt.execute<ProjectPortalLinkMutateResult>(
      'projects.portal.link.create',
      {
        projectId: input.projectId,
        label: input.label,
        tokenHash: tokenSha256(token),
        ...(input.allowedEmails ? { allowedEmails: input.allowedEmails } : {}),
      },
      { actor: asUser(input.actor ?? owner), orgId: input.targetOrgId ?? orgId, idempotencyKey: randomUUID() },
    );
    return { link: created.link, token };
  }

  async function seedSignEnvelope(targetOrgId: string, createdBy: string, tag: string, status?: string): Promise<string> {
    const fileId = randomUUID();
    const sha = createHash('sha256').update(`pdf-w33b-${tag}-${fileId}`).digest('hex');
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.file
          (org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes, source, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, 'application/pdf', 2048, 'sign_document', $7)`,
        [targetOrgId, fileId, sha, `org/${targetOrgId}/${sha}`, `content:${sha}`, `co-${tag}.pdf`, createdBy],
      ),
    );
    const created = await rt.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: `Phu luc eSign ${tag}`,
        sourceFileId: fileId,
      },
      { actor: asUser(owner), orgId: targetOrgId, idempotencyKey: randomUUID() },
    );
    if (status && status !== 'draft') {
      await admin((c) =>
        c.query(`UPDATE ludy_sign.envelope SET status = $3 WHERE org_id = $1 AND id = $2`, [
          targetOrgId,
          created.envelopeId,
          status,
        ]),
      );
    }
    return created.envelopeId;
  }

  function buildHttpApp(over?: {
    changeOrderDecidesPerMin?: number;
    changeOrderTokenDecidesPerMin?: number;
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
    });
    return createHttpApp({
      config,
      runtime: rt,
      store,
      authenticate: createAuthenticator(config, db),
      pool: appPool,
      aiEnabled: false,
      portalLimits: {
        views: new RateLimiter({ perMinute: 1000 }),
        otpRequest: new RateLimiter({ perMinute: 1000 }),
        emailOtpRequest: new RateLimiter({ perMinute: 1000 }),
        otpVerify: new RateLimiter({ perMinute: 1000 }),
        emailOtpVerify: new RateLimiter({ perMinute: 1000 }),
        feedback: new RateLimiter({ perMinute: 1000 }),
        changeOrderDecides: new RateLimiter({ perMinute: over?.changeOrderDecidesPerMin ?? 1000 }),
        changeOrderTokenDecides: new RateLimiter({ perMinute: over?.changeOrderTokenDecidesPerMin ?? 1000 }),
      },
    });
  }

  async function postDecide(
    targetApp: ReturnType<typeof createHttpApp>,
    params: {
      token?: string;
      query?: string;
      body: Record<string, unknown>;
      sessionHeader?: string;
      cookieHeader?: string;
      ip?: string;
    },
  ) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (params.token !== undefined) headers[PORTAL_TOKEN_HEADER] = params.token;
    if (params.sessionHeader !== undefined) headers[PORTAL_SESSION_HEADER] = params.sessionHeader;
    if (params.cookieHeader !== undefined) headers.cookie = params.cookieHeader;
    if (params.ip !== undefined) headers['x-forwarded-for'] = params.ip;
    return targetApp.request(`/api/projects/portal/change-order/decide${params.query ?? ''}`, {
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
    await setRolePasswords(adminUrl, { ludy_app: 'w33b-app-pw', ludy_worker: 'w33b-worker-pw' });

    const login = (role: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = role;
      u.password = password;
      return u.toString();
    };
    appUrl = login('ludy_app', 'w33b-app-pw');
    workerUrl = login('ludy_worker', 'w33b-worker-pw');

    appPool = createPool({ connectionString: appUrl, max: 6 });
    workerPool = createPool({ connectionString: workerUrl, max: 4 });
    db = createDb(appPool);
    workerDb = createDb(workerPool);

    const noSignManifests = TEST_MANIFESTS.filter((m) => !('ludy_sign' in m));
    const fullRegistry = {
      commands: [...kernelCommands, ...financeCommands, ...projectsCommands, ...signCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries, ...projectsQueries, ...signQueries],
    };

    rt = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      entitlements: async () => ['full'],
    }).register(fullRegistry);

    rtNoSign = new Runtime(db, {
      manifests: noSignManifests,
      absentModules: ['sign'],
      entitlements: async () => ['full'],
    }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });

    workerRt = new Runtime(workerDb, {
      manifests: TEST_MANIFESTS,
      entitlements: async () => ['full'],
    })
      .register(fullRegistry)
      .register({ commands: [orgPurgeCommand({ store })] });

    app = buildHttpApp();

    owner = await createPerson('owner');
    member = await createPerson('member');
    viewer = await createPerson('viewer');
    outsider = await createPerson('outsider');
    otherOrgOwner = await createPerson('other-org');

    const createdOrg = await createOrg(rt, asUser(owner), 'Cong ty Wave 33B');
    orgId = createdOrg.orgId;
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES
           ($1, $2, 'member'),
           ($1, $3, 'viewer'),
           ($1, $4, 'member')`,
        [orgId, member.id, viewer.id, outsider.id],
      ),
    );

    const otherOrg = await createOrg(rt, asUser(otherOrgOwner), 'Cong ty Khac 33B');
    otherOrgId = otherOrg.orgId;

    const proj = await rt.execute<{ projectId: string }>(
      'projects.project.create',
      {
        name: 'Du an Website Wave 33B',
        visibility: 'org',
        budgetAmount: '50000000.00',
        budgetCurrency: 'VND',
        budgetHours: '100.00',
        startOn: '2026-06-01',
        targetOn: '2026-07-01',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    projectId = proj.projectId;

    const privProj = await rt.execute<{ projectId: string }>(
      'projects.project.create',
      {
        name: 'Du an Rieng tu Wave 33B',
        visibility: 'private',
        budgetAmount: '20000000.00',
        budgetCurrency: 'VND',
        memberUserIds: [owner.id, member.id],
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    privateProjectId = privProj.projectId;
  }, 120_000);

  afterAll(async () => {
    await appPool?.end().catch(() => undefined);
    await workerPool?.end().catch(() => undefined);
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await root.end().catch(() => undefined);
    }
  });

  it('runs full scope change order lifecycle, apply deltas + guards, and Wave 28A billable milestone bridge', async () => {
    // Bound check: amountDelta above DB 12-digit cap returns 422 CHANGE_ORDER_INVALID_AMOUNT (never PG 500).
    await expectErrorCode(
      rt.execute(
        'projects.change_order.create',
        { projectId, title: 'Vuot han muc 12 chu so', amountDelta: '1000000000000.00' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'CHANGE_ORDER_INVALID_AMOUNT',
      422,
    );

    // 1. Create CO-001 (positive scope addition) and update draft.
    const co1Created = await rt.execute<ProjectChangeOrderMutateResult>(
      'projects.change_order.create',
      {
        projectId,
        title: 'Bo sung trang thanh toan QR',
        description: 'Them man hinh thanh toan VietQR va doi soat tu dong',
        amountDelta: '15000000.50',
        hoursDeltaMinutes: 150,
        scheduleDeltaDays: 7,
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const co1 = co1Created.changeOrder;
    expect(co1.seqNo).toBe(1);
    expect(co1.code).toBe('CO-001');
    expect(co1.status).toBe('draft');
    expect(co1.amountDelta).toBe('15000000.50');
    expect(co1.hoursDeltaMinutes).toBe(150);
    expect(co1.scheduleDeltaDays).toBe(7);
    expect(co1.tainted).toBe(true);

    // Update draft succeeds.
    const co1Updated = await rt.execute<ProjectChangeOrderMutateResult>(
      'projects.change_order.update',
      {
        projectId,
        changeOrderId: co1.id,
        title: 'Bo sung cong thanh toan VietQR',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(co1Updated.changeOrder.title).toBe('Bo sung cong thanh toan VietQR');

    // Cannot apply while draft.
    await expectErrorCode(
      rt.execute(
        'projects.change_order.apply',
        { projectId, changeOrderId: co1.id },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'CHANGE_ORDER_NOT_APPROVED',
      409,
    );

    // Record internal approval.
    const co1Approved = await rt.execute<ProjectChangeOrderMutateResult>(
      'projects.change_order.record_internal_decision',
      {
        projectId,
        changeOrderId: co1.id,
        decision: 'approved',
        approvedVia: 'internal',
        decidedByName: 'Nguyen Giam Doc',
        decisionNote: 'Da thong nhat qua hop tuan',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(co1Approved.changeOrder.status).toBe('approved');
    expect(co1Approved.changeOrder.approvedVia).toBe('internal');
    expect(co1Approved.changeOrder.decidedByUserId).toBe(owner.id);

    // Editing after decision fails with 409 CHANGE_ORDER_NOT_DRAFT.
    await expectErrorCode(
      rt.execute(
        'projects.change_order.update',
        { projectId, changeOrderId: co1.id, title: 'Sua lai' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'CHANGE_ORDER_NOT_DRAFT',
      409,
    );

    // Apply CO-001 with createMilestone: true -> updates budget (50M -> 65000000.50), hours (100 -> 102.50), targetOn (2026-07-01 -> 2026-07-08), creates billable milestone.
    const co1Applied = await rt.execute<ProjectChangeOrderApplyResult>(
      'projects.change_order.apply',
      {
        projectId,
        changeOrderId: co1.id,
        createMilestone: true,
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(co1Applied.changeOrder.status).toBe('applied');
    expect(co1Applied.projectBudgetAmount).toBe('65000000.50');
    expect(co1Applied.projectBudgetHours).toBe('102.50');
    expect(co1Applied.projectTargetOn).toBe('2026-07-08');
    expect(co1Applied.appliedMilestoneId).toBeTruthy();
    expect(co1Applied.changeOrder.appliedMilestoneId).toBe(co1Applied.appliedMilestoneId);

    // Verify Wave 28A milestone created with billable_amount = 15000000.5000 and VND currency.
    const msList = await rt.query<ProjectMilestonesListResult>(
      'projects.milestone.list',
      { projectId },
      { actor: asUser(owner), orgId },
    );
    const createdMs = msList.milestones.find((m) => m.id === co1Applied.appliedMilestoneId);
    expect(createdMs).toBeDefined();
    expect(createdMs?.name).toBe('CO-001: Bo sung cong thanh toan VietQR');
    expect(createdMs?.billableAmount).toBe('15000000.5000');
    expect(createdMs?.billingCurrency).toBe('VND');
    expect(createdMs?.billingStatus).toBe('none');
    expect(createdMs?.targetOn).toBe('2026-07-08');

    // Double-apply and cancelling an applied change order both fail with 409 CHANGE_ORDER_ALREADY_APPLIED.
    await expectErrorCode(
      rt.execute(
        'projects.change_order.apply',
        { projectId, changeOrderId: co1.id },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'CHANGE_ORDER_ALREADY_APPLIED',
      409,
    );
    await expectErrorCode(
      rt.execute(
        'projects.change_order.cancel',
        { projectId, changeOrderId: co1.id },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'CHANGE_ORDER_ALREADY_APPLIED',
      409,
    );

    // 2. Negative delta CO-002 succeeds within bounds and refuses milestone creation (amount <= 0).
    const co2 = (
      await rt.execute<ProjectChangeOrderMutateResult>(
        'projects.change_order.create',
        {
          projectId,
          title: 'Cat giam tinh nang bao cao nang cao',
          amountDelta: '-5000000.50',
          hoursDeltaMinutes: -90,
          scheduleDeltaDays: -2,
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).changeOrder;
    expect(co2.code).toBe('CO-002');
    await rt.execute(
      'projects.change_order.record_internal_decision',
      { projectId, changeOrderId: co2.id, decision: 'approved' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    await expectErrorCode(
      rt.execute(
        'projects.change_order.apply',
        { projectId, changeOrderId: co2.id, createMilestone: true },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'CHANGE_ORDER_MILESTONE_REQUIRES_POSITIVE_AMOUNT',
      422,
    );

    const co2Applied = await rt.execute<ProjectChangeOrderApplyResult>(
      'projects.change_order.apply',
      { projectId, changeOrderId: co2.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(co2Applied.projectBudgetAmount).toBe('60000000.00');
    expect(co2Applied.projectBudgetHours).toBe('101.00');
    expect(co2Applied.projectTargetOn).toBe('2026-07-06');

    // 3. Negative budget, negative hours, and schedule-before-start guards (422).
    const coNegBudget = (
      await rt.execute<ProjectChangeOrderMutateResult>(
        'projects.change_order.create',
        { projectId, title: 'Giam qua ngan sach', amountDelta: '-70000000.00' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).changeOrder;
    await rt.execute(
      'projects.change_order.record_internal_decision',
      { projectId, changeOrderId: coNegBudget.id, decision: 'approved' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await expectErrorCode(
      rt.execute(
        'projects.change_order.apply',
        { projectId, changeOrderId: coNegBudget.id },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'CHANGE_ORDER_NEGATIVE_BUDGET',
      422,
    );
    // Cancel CO-003 cleanly, and re-cancel fails with 409 CHANGE_ORDER_ALREADY_CANCELLED.
    const coCancelled = await rt.execute<ProjectChangeOrderMutateResult>(
      'projects.change_order.cancel',
      { projectId, changeOrderId: coNegBudget.id, reason: 'Nhap nham so am' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(coCancelled.changeOrder.status).toBe('cancelled');
    await expectErrorCode(
      rt.execute(
        'projects.change_order.cancel',
        { projectId, changeOrderId: coNegBudget.id },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'CHANGE_ORDER_ALREADY_CANCELLED',
      409,
    );

    const coNegHours = (
      await rt.execute<ProjectChangeOrderMutateResult>(
        'projects.change_order.create',
        { projectId, title: 'Giam qua so gio', hoursDeltaMinutes: -7000 },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).changeOrder;
    await rt.execute(
      'projects.change_order.record_internal_decision',
      { projectId, changeOrderId: coNegHours.id, decision: 'approved' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await expectErrorCode(
      rt.execute(
        'projects.change_order.apply',
        { projectId, changeOrderId: coNegHours.id },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'CHANGE_ORDER_NEGATIVE_HOURS',
      422,
    );

    const coBadSched = (
      await rt.execute<ProjectChangeOrderMutateResult>(
        'projects.change_order.create',
        { projectId, title: 'Lui ngay truoc start_on', scheduleDeltaDays: -60 },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).changeOrder;
    await rt.execute(
      'projects.change_order.record_internal_decision',
      { projectId, changeOrderId: coBadSched.id, decision: 'approved' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await expectErrorCode(
      rt.execute(
        'projects.change_order.apply',
        { projectId, changeOrderId: coBadSched.id },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'CHANGE_ORDER_INVALID_SCHEDULE',
      422,
    );
  });

  it('serves Client Portal v2 projection, enforces POST /api/projects/portal/change-order/decide security, OTP, rate limits, and zero budget mutation', async () => {
    const { link, token } = await createPortalLink({ projectId, label: 'Cong khach hang 33B' });

    const draftCo = (
      await rt.execute<ProjectChangeOrderMutateResult>(
        'projects.change_order.create',
        { projectId, title: 'Phu luc nhap khong hien thi', amountDelta: '2000000.00', portalLinkId: link.id },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).changeOrder;

    const sentCo = (
      await rt.execute<ProjectChangeOrderMutateResult>(
        'projects.change_order.create',
        {
          projectId,
          title: 'Phu luc gui len cong khach hang',
          description: 'Them ban dich tieng Anh',
          amountDelta: '8000000.00',
          hoursDeltaMinutes: 240,
          scheduleDeltaDays: 5,
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).changeOrder;

    // send_to_portal without portalLinkId when unset fails with 422 CHANGE_ORDER_PORTAL_LINK_REQUIRED.
    await expectErrorCode(
      rt.execute(
        'projects.change_order.send_to_portal',
        { projectId, changeOrderId: sentCo.id },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'CHANGE_ORDER_PORTAL_LINK_REQUIRED',
      422,
    );

    const sentRes = await rt.execute<ProjectChangeOrderMutateResult>(
      'projects.change_order.send_to_portal',
      { projectId, changeOrderId: sentCo.id, portalLinkId: link.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(sentRes.changeOrder.status).toBe('sent');
    expect(sentRes.changeOrder.portalLinkId).toBe(link.id);

    // portal_link_open_v2 includes sentCo and excludes draftCo; omits all internal keys; v1 stays untouched.
    const viewV2 = (await portalView(rt, { token })) as Extract<
      ProjectPortalPublicView,
      { requiresEmailOtp: false }
    >;
    expect(viewV2.requiresEmailOtp).toBe(false);
    expect(viewV2.changeOrders?.map((c) => c.id)).toEqual([sentCo.id]);
    const publicCo = viewV2.changeOrders![0]!;
    expect(publicCo.amountDelta).toBe('8000000.00');
    expect(publicCo.currency).toBe('VND');
    expect(publicCo.tainted).toBe(true);
    expect('decidedByUserId' in publicCo).toBe(false);
    expect('decidedByEmailHash' in publicCo).toBe(false);
    expect('esignEnvelopeId' in publicCo).toBe(false);
    expect('appliedMilestoneId' in publicCo).toBe(false);
    expect('createdBy' in publicCo).toBe(false);

    const viewV1 = await portalViewLegacyV1(rt, { token });
    expect(viewV1).not.toBeNull();
    expect(viewV1 && 'changeOrders' in viewV1).toBe(false);

    // Token placed in URL query -> 400 PORTAL_QUERY_TOKEN_FORBIDDEN; missing header token altogether -> opaque 404.
    const queryTokenRes = await postDecide(app, {
      query: `?token=${token}`,
      body: { changeOrderId: sentCo.id, decision: 'approved', decidedByName: 'Khach A' },
    });
    expect(queryTokenRes.status).toBe(400);
    expect(((await queryTokenRes.json()) as { code: string }).code).toBe('PORTAL_QUERY_TOKEN_FORBIDDEN');

    const noHeaderRes = await postDecide(app, {
      body: { changeOrderId: sentCo.id, decision: 'approved', decidedByName: 'Khach A' },
    });
    expect(noHeaderRes.status).toBe(404);

    // Attempting to decide a draft change order via public portal -> opaque 404.
    const draftAttempt = await postDecide(app, {
      token,
      body: { changeOrderId: draftCo.id, decision: 'approved', decidedByName: 'Khach A' },
    });
    expect(draftAttempt.status).toBe(404);

    // Capture project budget before public portal decision.
    const beforeBudget = await admin(async (c) => {
      const r = await c.query<{ budget_amount: string; budget_hours: string; target_on: string }>(
        'SELECT budget_amount::text, budget_hours::text, target_on::text FROM ludy_projects.project WHERE org_id = $1 AND id = $2',
        [orgId, projectId],
      );
      return r.rows[0]!;
    });

    // Public portal client approves sentCo -> 200 OK, tainted = true, approvedVia = 'portal', ZERO mutation of project!
    const decideRes = await postDecide(app, {
      token,
      body: {
        changeOrderId: sentCo.id,
        decision: 'approved',
        decidedByName: 'Tran Khach Hang',
        decisionNote: 'Dong y phat sinh tieng Anh',
      },
    });
    expect(decideRes.status).toBe(200);
    const decideJson = (await decideRes.json()) as { changeOrder: { status: string; approvedVia: string; tainted: boolean } };
    expect(decideJson.changeOrder.status).toBe('approved');
    expect(decideJson.changeOrder.approvedVia).toBe('portal');
    expect(decideJson.changeOrder.tainted).toBe(true);

    const afterBudget = await admin(async (c) => {
      const r = await c.query<{ budget_amount: string; budget_hours: string; target_on: string }>(
        'SELECT budget_amount::text, budget_hours::text, target_on::text FROM ludy_projects.project WHERE org_id = $1 AND id = $2',
        [orgId, projectId],
      );
      return r.rows[0]!;
    });
    expect(afterBudget).toEqual(beforeBudget);

    // Double-decide -> 409 CHANGE_ORDER_ALREADY_DECIDED.
    const secondDecide = await postDecide(app, {
      token,
      body: { changeOrderId: sentCo.id, decision: 'declined', decidedByName: 'Tran Khach Hang' },
    });
    expect(secondDecide.status).toBe(409);
    expect(((await secondDecide.json()) as { code: string }).code).toBe('CHANGE_ORDER_ALREADY_DECIDED');

    // Privacy guard: an internal decision recorded on a sent CO MUST NOT leak its internal decisionNote
    // onto the unauthenticated Client Portal via portal_link_open_v2 (only approved_via = 'portal' projects decisionNote).
    const sentThenInternalCo = (
      await rt.execute<ProjectChangeOrderMutateResult>(
        'projects.change_order.create',
        { projectId, title: 'Phu luc gui cong roi quyet dinh noi bo', amountDelta: '900000.00', portalLinkId: link.id },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).changeOrder;
    await rt.execute(
      'projects.change_order.send_to_portal',
      { projectId, changeOrderId: sentThenInternalCo.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'projects.change_order.record_internal_decision',
      {
        projectId,
        changeOrderId: sentThenInternalCo.id,
        decision: 'declined',
        approvedVia: 'internal',
        decisionNote: 'INTERNAL_STAFF_ONLY_NOTE_DO_NOT_LEAK',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const v2AfterDecisions = (await portalView(rt, { token })) as Extract<
      ProjectPortalPublicView,
      { requiresEmailOtp: false }
    >;
    expect(v2AfterDecisions.requiresEmailOtp).toBe(false);
    const portalApprovedProj = v2AfterDecisions.changeOrders?.find((c) => c.id === sentCo.id);
    const internalDecidedProj = v2AfterDecisions.changeOrders?.find((c) => c.id === sentThenInternalCo.id);
    expect(portalApprovedProj?.decisionNote).toBe('Dong y phat sinh tieng Anh');
    expect(internalDecidedProj?.approvedVia).toBe('internal');
    expect(internalDecidedProj?.status).toBe('declined');
    expect(internalDecidedProj?.decisionNote).toBeNull();

    // SQL CHECK enforces tainted = true forever.
    await expect(
      admin((c) =>
        c.query('UPDATE ludy_projects.project_change_order SET tainted = false WHERE org_id = $1 AND id = $2', [
          orgId,
          sentCo.id,
        ]),
      ),
    ).rejects.toThrow();

    // OTP-protected portal link: 401 without session, 200 with verified OTP session + 64-hex HMAC decided_by_email_hash.
    const clientEmail = 'khach-otp@w33b.test';
    const { link: otpLink, token: otpToken } = await createPortalLink({
      projectId,
      label: 'Cong OTP 33B',
      allowedEmails: [clientEmail],
    });
    const otpCo = (
      await rt.execute<ProjectChangeOrderMutateResult>(
        'projects.change_order.create',
        { projectId, title: 'Phu luc can OTP', amountDelta: '3000000.00', portalLinkId: otpLink.id },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).changeOrder;
    await rt.execute(
      'projects.change_order.send_to_portal',
      { projectId, changeOrderId: otpCo.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    const noOtpRes = await postDecide(app, {
      token: otpToken,
      body: { changeOrderId: otpCo.id, decision: 'declined', decidedByName: 'Khach OTP' },
    });
    expect(noOtpRes.status).toBe(401);
    expect(((await noOtpRes.json()) as { code: string }).code).toBe('PORTAL_OTP_REQUIRED');

    // Request + deliver + verify OTP via HTTP edge.
    const sentMails: OutboundMail[] = [];
    const mailProvider: MailProvider = {
      name: 'memory_test',
      enabled: true,
      sendRetrySafety: 'idempotent',
      send: async (msg) => {
        sentMails.push(msg);
        return { status: 'accepted', providerMessageId: `<${randomUUID()}@w33b.test>` };
      },
    };
    const otpReqRes = await app.request('/api/projects/portal/otp/request', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: otpToken, email: clientEmail }),
    });
    expect(otpReqRes.status).toBe(200);

    const otpJob = await admin(async (c) => {
      const r = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.mail_message WHERE org_id = $1 AND status = 'queued' ORDER BY created_at DESC LIMIT 1`,
        [orgId],
      );
      return r.rows[0]!;
    });
    await runMailJob(
      {
        workerDb,
        runtime: workerRt,
        mailer: mailProvider,
        templates: MAIL_TEMPLATES,
        store,
        publicUrl: 'http://localhost:8080/',
        bounceDomain: null,
      },
      { orgId, messageId: otpJob.id },
    );
    const otpCodeMatch = /\b(\d{6})\b/.exec(sentMails[0]?.text ?? '');
    expect(otpCodeMatch).not.toBeNull();

    const otpVerifyRes = await app.request('/api/projects/portal/otp/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: otpToken, email: clientEmail, code: otpCodeMatch![1] }),
    });
    expect(otpVerifyRes.status).toBe(200);
    const verifyJson = (await otpVerifyRes.json()) as { sessionToken: string };
    expect(verifyJson.sessionToken).toBeTruthy();

    const otpDecideRes = await postDecide(app, {
      token: otpToken,
      sessionHeader: verifyJson.sessionToken,
      body: {
        changeOrderId: otpCo.id,
        decision: 'declined',
        decidedByName: 'Khach OTP',
        decisionNote: 'Chua can trong dot nay',
      },
    });
    expect(otpDecideRes.status).toBe(200);

    const dbOtpCo = await admin(async (c) => {
      const r = await c.query<{ decided_by_email_hash: string | null; status: string }>(
        'SELECT decided_by_email_hash, status FROM ludy_projects.project_change_order WHERE org_id = $1 AND id = $2',
        [orgId, otpCo.id],
      );
      return r.rows[0]!;
    });
    expect(dbOtpCo.status).toBe('declined');
    expect(dbOtpCo.decided_by_email_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(dbOtpCo.decided_by_email_hash).not.toContain(clientEmail);

    // Rate limiting: per-token-hash and per-IP 429 guards.
    const tightApp = buildHttpApp({ changeOrderDecidesPerMin: 50, changeOrderTokenDecidesPerMin: 1 });
    const r1 = await postDecide(tightApp, {
      token,
      ip: '198.51.100.10',
      body: { changeOrderId: sentCo.id, decision: 'approved', decidedByName: 'Khach' },
    });
    expect(r1.status).toBe(409);
    const r2 = await postDecide(tightApp, {
      token,
      ip: '198.51.100.11',
      body: { changeOrderId: sentCo.id, decision: 'approved', decidedByName: 'Khach' },
    });
    expect(r2.status).toBe(429);
    expect(r2.headers.get('retry-after')).toBeTruthy();

    // Deleting a portal link with ON DELETE SET NULL preserves an existing 'sent' change order cleanly.
    const { link: delLink } = await createPortalLink({ projectId, label: 'Link se xoa' });
    const sentKeep = (
      await rt.execute<ProjectChangeOrderMutateResult>(
        'projects.change_order.create',
        { projectId, title: 'Giu lai sau khi xoa link', portalLinkId: delLink.id },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).changeOrder;
    await rt.execute(
      'projects.change_order.send_to_portal',
      { projectId, changeOrderId: sentKeep.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await admin((c) => c.query('DELETE FROM ludy_projects.portal_link WHERE org_id = $1 AND id = $2', [orgId, delLink.id]));
    const afterDel = await admin(async (c) => {
      const r = await c.query<{ status: string; portal_link_id: string | null }>(
        'SELECT status, portal_link_id FROM ludy_projects.project_change_order WHERE org_id = $1 AND id = $2',
        [orgId, sentKeep.id],
      );
      return r.rows[0]!;
    });
    expect(afterDel.status).toBe('sent');
    expect(afterDel.portal_link_id).toBeNull();
  });

  it('enforces eSign verification, RBAC/redaction, private/cross-org isolation, agent zero-access, and template guard', async () => {
    const validEnvId = await seedSignEnvelope(orgId, owner.id, 'completed', 'completed');
    const draftEnvId = await seedSignEnvelope(orgId, owner.id, 'draft');
    const declinedEnvId = await seedSignEnvelope(orgId, owner.id, 'declined', 'declined');

    const orgCo = (
      await rt.execute<ProjectChangeOrderMutateResult>(
        'projects.change_order.create',
        { projectId, title: 'Phu luc ky eSign', amountDelta: '4000000.00' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).changeOrder;

    // Sign OFF -> 404 MODULE_OFF.
    await expectErrorCode(
      rtNoSign.execute(
        'projects.change_order.record_internal_decision',
        {
          projectId,
          changeOrderId: orgCo.id,
          decision: 'approved',
          approvedVia: 'esign',
          esignEnvelopeId: validEnvId,
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'MODULE_OFF',
      404,
    );

    // Unsigned draft and declined eSign envelopes cannot approve -> 422 CHANGE_ORDER_ESIGN_ENVELOPE_INVALID.
    for (const badEnvId of [draftEnvId, declinedEnvId]) {
      await expectErrorCode(
        rt.execute(
          'projects.change_order.record_internal_decision',
          {
            projectId,
            changeOrderId: orgCo.id,
            decision: 'approved',
            approvedVia: 'esign',
            esignEnvelopeId: badEnvId,
          },
          { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
        ),
        'CHANGE_ORDER_ESIGN_ENVELOPE_INVALID',
        422,
      );
    }

    // Valid eSign envelope succeeds.
    const esignOk = await rt.execute<ProjectChangeOrderMutateResult>(
      'projects.change_order.record_internal_decision',
      {
        projectId,
        changeOrderId: orgCo.id,
        decision: 'approved',
        approvedVia: 'esign',
        esignEnvelopeId: validEnvId,
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(esignOk.changeOrder.approvedVia).toBe('esign');
    expect(esignOk.changeOrder.esignEnvelopeId).toBe(validEnvId);

    // Private project refuses eSign -> 422 CHANGE_ORDER_PRIVATE_PROJECT_ESIGN_FORBIDDEN.
    const privCo = (
      await rt.execute<ProjectChangeOrderMutateResult>(
        'projects.change_order.create',
        { projectId: privateProjectId, title: 'Phu luc rieng tu', amountDelta: '999000.00' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).changeOrder;
    await expectErrorCode(
      rt.execute(
        'projects.change_order.record_internal_decision',
        {
          projectId: privateProjectId,
          changeOrderId: privCo.id,
          decision: 'approved',
          approvedVia: 'esign',
          esignEnvelopeId: validEnvId,
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'CHANGE_ORDER_PRIVATE_PROJECT_ESIGN_FORBIDDEN',
      422,
    );

    // Non-manager member/viewer read: amountDelta & money totals redacted to null, moneyVisible = false.
    const memberList = await rt.query<ProjectChangeOrderListResult>(
      'projects.change_order.list',
      { projectId },
      { actor: asUser(member), orgId },
    );
    expect(memberList.moneyVisible).toBe(false);
    expect(memberList.totals.pendingAmountDelta).toBeNull();
    expect(memberList.totals.approvedAmountDelta).toBeNull();
    expect(memberList.totals.appliedAmountDelta).toBeNull();
    expect(memberList.totals.netApprovedAmountDelta).toBeNull();
    expect(memberList.items.every((i) => i.amountDelta === null)).toBe(true);

    const viewerGet = await rt.query<ProjectChangeOrderGetResult>(
      'projects.change_order.get',
      { projectId, changeOrderId: orgCo.id },
      { actor: asUser(viewer), orgId },
    );
    expect(viewerGet.moneyVisible).toBe(false);
    expect(viewerGet.changeOrder.amountDelta).toBeNull();

    // Non-manager cannot mutate (403 FORBIDDEN).
    await expectErrorCode(
      rt.execute(
        'projects.change_order.create',
        { projectId, title: 'Khong duoc tao' },
        { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
      ),
      'FORBIDDEN',
      403,
    );

    // Private project outsider gets 404 PROJECT_NOT_FOUND; cross-org gets 404.
    await expectErrorCode(
      rt.query('projects.change_order.list', { projectId: privateProjectId }, { actor: asUser(outsider), orgId }),
      'PROJECT_NOT_FOUND',
      404,
    );
    await expectErrorCode(
      rt.query('projects.change_order.list', { projectId }, { actor: asUser(otherOrgOwner), orgId: otherOrgId }),
      'PROJECT_NOT_FOUND',
      404,
    );

    // Real sealed agent context reads org projects (positive control) but ZERO rows from project_change_order under RLS;
    // sealed system context reads > 0 rows from project_change_order (positive control).
    const agentInst = await rt.execute<{ agentId: string; positionId: string }>(
      'kernel.agent.template.install',
      { templateKey: 'finance.chief_accountant', reportsTo: null },
      { actor: asMfa(owner), orgId },
    );
    await rt.execute(
      'kernel.task.create',
      { title: 'Viec cho agent kiem tra RLS', assigneePositionId: agentInst.positionId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const agentRun = await workerRt.execute<{ runId: string | null }>(
      'kernel.agent.run.start',
      { agentId: agentInst.agentId },
      { actor: { type: 'system', component: 'wave33b-test' }, orgId },
    );
    expect(agentRun.runId).toBeTruthy();

    const rlsProbe = await workerPool.connect().then(async (client) => {
      try {
        await client.query('BEGIN');
        await client.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
        const sysCo = await client.query<{ cnt: string }>(
          'SELECT count(*)::text AS cnt FROM ludy_projects.project_change_order',
        );
        await client.query('ROLLBACK');

        await client.query('BEGIN');
        await client.query('SELECT ludy_kernel.enter_agent_context($1::uuid, $2::uuid, $3::uuid)', [
          orgId,
          agentInst.agentId,
          agentRun.runId,
        ]);
        const agentProjects = await client.query<{ cnt: string }>(
          'SELECT count(*)::text AS cnt FROM ludy_projects.project',
        );
        const agentCo = await client.query<{ cnt: string }>(
          'SELECT count(*)::text AS cnt FROM ludy_projects.project_change_order',
        );
        await client.query('ROLLBACK');
        return {
          sysCoCount: Number(sysCo.rows[0]!.cnt),
          agentProjectCount: Number(agentProjects.rows[0]!.cnt),
          agentCoCount: Number(agentCo.rows[0]!.cnt),
        };
      } finally {
        client.release();
      }
    });
    expect(rlsProbe.sysCoCount).toBeGreaterThan(0);
    expect(rlsProbe.agentProjectCount).toBeGreaterThan(0);
    expect(rlsProbe.agentCoCount).toBe(0);

    // Non-template guard trigger blocks inserting a change order on is_template = true project.
    const tpl = await rt.execute<{ templateId: string }>(
      'projects.template.create',
      { name: 'Mau du an 33B', sourceProjectId: projectId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await expect(
      admin((c) =>
        c.query(
          `INSERT INTO ludy_projects.project_change_order (org_id, project_id, seq_no, code, title, created_by)
           VALUES ($1, $2, 1, 'CO-001', 'Khong cho tren mau', $3)`,
          [orgId, tpl.templateId, owner.id],
        ),
      ),
    ).rejects.toThrow(/template/i);
  });

  it('supports PDPL erasure, offboarding export (omitting decided_by_email_hash), and org_purge', async () => {
    const pdplEmail = 'pdpl-co-person@w33b.test';
    const pdplCo = (
      await rt.execute<ProjectChangeOrderMutateResult>(
        'projects.change_order.create',
        {
          projectId: privateProjectId,
          title: `Phu luc cho ${pdplEmail}`,
          description: `Chi tiet lien he ${pdplEmail}`,
          amountDelta: '1200000.00',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).changeOrder;
    await rt.execute(
      'projects.change_order.record_internal_decision',
      {
        projectId: privateProjectId,
        changeOrderId: pdplCo.id,
        decision: 'approved',
        decidedByName: `Anh ${pdplEmail}`,
        decisionNote: `Xac nhan tu ${pdplEmail}`,
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    // Offboarding export includes project_change_order rows and omits decided_by_email_hash.
    const exportRows: Array<Record<string, unknown>> = [];
    await workerRt.stream(
      'kernel.org.export.snapshot',
      { table: 'projects.project_change_order' },
      { actor: { type: 'system', component: 'org-export' }, orgId },
      async (raw) => {
        for (const line of (raw as { lines: string[] }).lines) {
          exportRows.push(JSON.parse(line) as Record<string, unknown>);
        }
      },
    );
    const exported = exportRows.find((r) => r.id === pdplCo.id);
    expect(exported).toBeDefined();
    expect('decided_by_email_hash' in exported!).toBe(false);

    // PDPL erasure redacts title, description, decision_note, and decided_by_name.
    await rt.execute(
      'kernel.personal_data.erase',
      { value: pdplEmail },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );
    const erased = await admin(async (c) => {
      const r = await c.query<{
        title: string;
        description: string | null;
        decision_note: string | null;
        decided_by_name: string | null;
      }>(
        `SELECT title, description, decision_note, decided_by_name
           FROM ludy_projects.project_change_order
          WHERE org_id = $1 AND id = $2`,
        [orgId, pdplCo.id],
      );
      return r.rows[0]!;
    });
    expect(erased.title).not.toContain(pdplEmail);
    expect(erased.description ?? '').not.toContain(pdplEmail);
    expect(erased.decision_note ?? '').not.toContain(pdplEmail);
    expect(erased.decided_by_name ?? '').not.toContain(pdplEmail);

    // Org purge deletes ludy_projects.project_change_order cleanly before portal_link and project.
    const purgeOwner = await createPerson('purge-owner');
    const purgeOrgRes = await createOrg(rt, asUser(purgeOwner), 'Cong ty Purge 33B');
    const purgeProj = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Du an Purge 33B', visibility: 'org' },
        { actor: asUser(purgeOwner), orgId: purgeOrgRes.orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;
    const { link: purgeLink } = await createPortalLink({
      targetOrgId: purgeOrgRes.orgId,
      actor: purgeOwner,
      projectId: purgeProj,
      label: 'Cong Purge 33B',
    });
    await rt.execute<ProjectChangeOrderMutateResult>(
      'projects.change_order.create',
      { projectId: purgeProj, title: 'Phu luc se bi purge', portalLinkId: purgeLink.id },
      { actor: asUser(purgeOwner), orgId: purgeOrgRes.orgId, idempotencyKey: randomUUID() },
    );

    const dayMs = 24 * 60 * 60 * 1000;
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [purgeOrgRes.orgId]);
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

    const purgeOutcome = await purgeOrg(workerRt, 30, { ref: purgeOrgRes.orgId, reason: 'Wave 33B purge test' });
    expect(purgeOutcome.kind).toBe('purged');

    const remaining = await admin(async (c) => {
      const r = await c.query<{ cnt: string }>(
        'SELECT count(*)::text AS cnt FROM ludy_projects.project_change_order WHERE org_id = $1',
        [purgeOrgRes.orgId],
      );
      return Number(r.rows[0]!.cnt);
    });
    expect(remaining).toBe(0);
  });
});
