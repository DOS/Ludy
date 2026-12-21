// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 + HTTP edge integration tests for Wave 35A Slice 1 (#10803):
// Client Portal VietQR Cash-Collection Strip, Retainer Statement & Handover CSAT Engine.
// Covers:
//  - Fail-closed defaults on portal_link opt-in columns (showPaymentStrip, paymentBankAccountId, showRetainerStatement, allowHandoverCsat)
//  - RBAC enforcement (org owner/admin only for payment strip & bank options; project managers for retainer/CSAT; invalid/unavailable Finance bank errors)
//  - Client Portal VietQR cash-collection strip: offline EMVCo VietQR for VND with verified BIN, non-VND null QR,
//    decimal.js remainingAmount/totals, https:// paymentUrl sanitization (javascript: stripped), Finance app OFF fail-closed stripping, zero cost/margin/PII leaks
//  - Client-safe retainer hour statement: billable minutes only, computeRetainerCycleBurnSummary metrics, zero non-billable/cost/employee leaks
//  - POST /api/projects/portal/csat: x-portal-token header only (pre-body token validation + IP & token rate limits),
//    401 OTP gate + HMAC submitter_email_hash, 403 disabled gate, opaque 404 on cross-org/unshared/other-portal targets,
//    409 duplicate guard, server-enforced rating <= 3 -> allowTestimonialUse = false & needs_recovery, rating >= 4 -> testimonial opt-in, tainted = true
//  - Authenticated projects.portal.payment_bank_options, projects.portal.csat.list, and projects.portal.csat.resolve
//  - Private-project & cross-org isolation, agent zero-access RLS, SQL tainted=true CHECK, template guard
//  - Offboarding export (omitting submitter_email_hash), PDPL erasure, and ludy_kernel.org_purge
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
  vietnamToday,
  type ProjectHandoverPackMutateResult,
  type ProjectPortalCsatListResult,
  type ProjectPortalCsatResolveResult,
  type ProjectPortalLinkMutateResult,
  type ProjectPortalPaymentBankOptionsResult,
  type ProjectPortalPublicView,
} from '@ludy/kernel-contract';
import {
  contentGeneration,
  DomainError,
  Runtime,
  sha256Hex,
  type BlobStore,
  type UserActor,
} from '@ludy/kernel-runtime';
import { resolveRetainerPeriodWindow, vietQrForBank } from '@ludy/l10n-vn';
import type { MailProvider, OutboundMail } from '@ludy/mail';
import { financeCommands, financeManifest, financeQueries } from '@ludy/mod-finance';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { runMailJob } from '../src/mail-queue.ts';
import { MAIL_TEMPLATES } from '../src/mail-templates.ts';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { buildPortalVietQrMemo, portalView, portalViewLegacyV1 } from '../src/projects-portal.ts';
import { RateLimiter } from '../src/rate-limit.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SECRET = 'test-only-jwt-secret-wave35a-s1-portal-cash-retainer-csat-0123456789';
const ISSUER = 'https://issuer.wave35a.test';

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

suite('Wave 35A Slice 1: Client Portal VietQR Cash Strip, Retainer Statement & Handover CSAT (#10803)', () => {
  const dbName = `ludy_test_w35a_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let rtNoFinance: Runtime;
  let workerRt: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();

  type Person = { id: string; subject: string; email: string };
  let owner: Person;
  let projectOwnerMember: Person;
  let plainMember: Person;
  let viewer: Person;
  let outsider: Person;
  let otherOrgOwner: Person;

  let orgId = '';
  let otherOrgId = '';
  let defaultEntityId = '';
  let otherOrgEntityId = '';
  let projectId = '';
  let privateProjectId = '';
  let otherOrgProjectId = '';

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
    const email = `${tag}-${randomUUID().slice(0, 8)}@w35a.test`;
    const id = await upsertIdentity(db, { issuer: ISSUER, subject, email, name: `User ${tag}` });
    return { id, subject, email };
  }

  async function createPortalLink(input: {
    targetOrgId?: string;
    actor?: Person;
    projectId: string;
    label: string;
    allowedEmails?: string[];
    showPaymentStrip?: boolean;
    paymentBankAccountId?: string | null;
    showRetainerStatement?: boolean;
    allowHandoverCsat?: boolean;
  }) {
    const token = randomBytes(32).toString('base64url');
    const created = await rt.execute<ProjectPortalLinkMutateResult>(
      'projects.portal.link.create',
      {
        projectId: input.projectId,
        label: input.label,
        tokenHash: tokenSha256(token),
        ...(input.allowedEmails ? { allowedEmails: input.allowedEmails } : {}),
        ...(input.showPaymentStrip !== undefined ? { showPaymentStrip: input.showPaymentStrip } : {}),
        ...(input.paymentBankAccountId !== undefined ? { paymentBankAccountId: input.paymentBankAccountId } : {}),
        ...(input.showRetainerStatement !== undefined ? { showRetainerStatement: input.showRetainerStatement } : {}),
        ...(input.allowHandoverCsat !== undefined ? { allowHandoverCsat: input.allowHandoverCsat } : {}),
      },
      { actor: asUser(input.actor ?? owner), orgId: input.targetOrgId ?? orgId, idempotencyKey: randomUUID() },
    );
    return { link: created.link, token };
  }

  function buildHttpApp(over?: {
    csatSubmitsPerMin?: number;
    csatTokenSubmitsPerMin?: number;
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
        csatSubmit: new RateLimiter({ perMinute: over?.csatSubmitsPerMin ?? 1000 }),
        csatTokenSubmit: new RateLimiter({ perMinute: over?.csatTokenSubmitsPerMin ?? 1000 }),
      },
    });
  }

  async function postCsat(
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
    return targetApp.request(`/api/projects/portal/csat${params.query ?? ''}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(params.body),
    });
  }

  async function postPortalView(
    targetApp: ReturnType<typeof createHttpApp>,
    token: string,
    extra?: { sessionHeader?: string; cookieHeader?: string },
  ) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (extra?.sessionHeader) headers[PORTAL_SESSION_HEADER] = extra.sessionHeader;
    if (extra?.cookieHeader) headers.cookie = extra.cookieHeader;
    return targetApp.request('/api/projects/portal/view', {
      method: 'POST',
      headers,
      body: JSON.stringify({ token }),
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

    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.w35a.test' }), ...financeQueries, ...projectsQueries],
    });
    rtNoFinance = new Runtime(db, {
      manifests: TEST_MANIFESTS.filter((t) => t !== financeManifest.tables),
    }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.w35a.test' }), ...projectsQueries],
    });
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, orgPurgeCommand({ store }), ...financeCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.w35a.test' }), ...financeQueries, ...projectsQueries],
    });

    owner = await createPerson('owner');
    projectOwnerMember = await createPerson('proj-owner');
    plainMember = await createPerson('member');
    viewer = await createPerson('viewer');
    outsider = await createPerson('outsider');
    otherOrgOwner = await createPerson('other-owner');

    orgId = (await createOrg(rt, asUser(owner), 'Cong ty Wave 35A')).orgId;
    otherOrgId = (await createOrg(rt, asUser(otherOrgOwner), 'Cong ty Khac 35A')).orgId;

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES
          ($1, $2, 'member'),
          ($1, $3, 'member'),
          ($1, $4, 'viewer'),
          ($1, $5, 'member')`,
        [orgId, projectOwnerMember.id, plainMember.id, viewer.id, outsider.id],
      );
      defaultEntityId = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1',
          [orgId],
        )
      ).rows[0]!.id;
      otherOrgEntityId = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1',
          [otherOrgId],
        )
      ).rows[0]!.id;
    });

    projectId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        {
          name: 'Du an Trien khai Wave 35A',
          visibility: 'org',
          ownerUserId: projectOwnerMember.id,
          billingMode: 'retainer',
          budgetAmount: '50000000',
          budgetCurrency: 'VND',
          budgetHours: '120',
          defaultHourlyCostRate: '450000',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;

    privateProjectId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        {
          name: 'Du an Rieng tu Wave 35A',
          visibility: 'private',
          memberUserIds: [plainMember.id, viewer.id],
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;

    otherOrgProjectId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Du an Org Khac 35A', visibility: 'org' },
        { actor: asUser(otherOrgOwner), orgId: otherOrgId, idempotencyKey: randomUUID() },
      )
    ).projectId;

    app = buildHttpApp();
  }, 300_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces fail-closed defaults, RBAC, and Finance bank validation for portal link opt-ins', async () => {
    const vcbBankId = randomUUID();
    const unknownBankId = randomUUID();
    const otherOrgBankId = randomUUID();

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_finance.bank_account_number (org_id, id, legal_entity_id, bank_account, account_number, bank_code)
         VALUES ($1, $2, $3, '1121', '0011223344', 'VCB'),
                ($1, $4, $3, '1121', '9988776655', NULL),
                ($5, $6, $7, '1121', '5544332211', 'VCB')`,
        [orgId, vcbBankId, defaultEntityId, unknownBankId, otherOrgId, otherOrgBankId, otherOrgEntityId],
      );
    });

    // Default portal link is strictly fail-closed on all three Wave 35A opt-ins.
    const { link: defaultLink, token: defaultToken } = await createPortalLink({
      projectId,
      label: 'Portal Mac Dinh',
    });
    expect(defaultLink.showPaymentStrip).toBe(false);
    expect(defaultLink.paymentBankAccountId).toBeNull();
    expect(defaultLink.showRetainerStatement).toBe(false);
    expect(defaultLink.allowHandoverCsat).toBe(false);

    // Public portal view returns null for paymentStrip, retainerStatement, and csat while fail-closed.
    const defaultView = await portalView(rt, { token: defaultToken });
    expect(defaultView).not.toBeNull();
    expect(defaultView!.requiresEmailOtp).toBe(false);
    if (defaultView && !defaultView.requiresEmailOtp) {
      expect(defaultView.paymentStrip).toBeNull();
      expect(defaultView.retainerStatement).toBeNull();
      expect(defaultView.csat).toBeNull();
    }

    // Legacy v1 view stays untouched and omits Wave 35A fields.
    const legacyV1 = await portalViewLegacyV1(rt, { token: defaultToken });
    expect(legacyV1).not.toBeNull();
    if (legacyV1) {
      const legacyObj = legacyV1 as unknown as Record<string, unknown>;
      expect('paymentStrip' in legacyObj).toBe(false);
      expect('retainerStatement' in legacyObj).toBe(false);
      expect('csat' in legacyObj).toBe(false);
    }

    // Owner/admin can query paymentBankOptions; viewer and non-admin members are refused (403 FORBIDDEN).
    const bankOpts = await rt.query<ProjectPortalPaymentBankOptionsResult>(
      'projects.portal.payment_bank_options',
      { projectId },
      { actor: asUser(owner), orgId },
    );
    expect(bankOpts.financeAvailable).toBe(true);
    expect(bankOpts.banks.find((b) => b.id === vcbBankId)).toMatchObject({
      accountNumber: '0011223344',
      bankCode: 'VCB',
      vietQrSupported: true,
    });
    expect(bankOpts.banks.find((b) => b.id === unknownBankId)).toMatchObject({
      accountNumber: '9988776655',
      bankCode: null,
      vietQrSupported: false,
    });
    expect(bankOpts.banks.find((b) => b.id === otherOrgBankId)).toBeUndefined();

    await expectErrorCode(
      rt.query('projects.portal.payment_bank_options', { projectId }, { actor: asUser(plainMember), orgId }),
      'FORBIDDEN',
      403,
    );
    await expectErrorCode(
      rt.query('projects.portal.payment_bank_options', { projectId }, { actor: asUser(viewer), orgId }),
      'FORBIDDEN',
      403,
    );

    // When Finance is not installed, paymentBankOptions degrades gracefully and selecting a bank fails with 422.
    const noFinOpts = await rtNoFinance.query<ProjectPortalPaymentBankOptionsResult>(
      'projects.portal.payment_bank_options',
      { projectId },
      { actor: asUser(owner), orgId },
    );
    expect(noFinOpts.financeAvailable).toBe(false);
    expect(noFinOpts.banks).toEqual([]);

    await expectErrorCode(
      rtNoFinance.execute(
        'projects.portal.link.update',
        {
          portalLinkId: defaultLink.id,
          showPaymentStrip: true,
          paymentBankAccountId: vcbBankId,
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PORTAL_PAYMENT_FINANCE_UNAVAILABLE',
      422,
    );

    // Cross-org or nonexistent paymentBankAccountId -> 422 PORTAL_PAYMENT_BANK_INVALID.
    await expectErrorCode(
      rt.execute(
        'projects.portal.link.update',
        {
          portalLinkId: defaultLink.id,
          paymentBankAccountId: otherOrgBankId,
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PORTAL_PAYMENT_BANK_INVALID',
      422,
    );

    // Project owner (member role) cannot enable showPaymentStrip or bind paymentBankAccountId (org owner/admin only).
    await expectErrorCode(
      rt.execute(
        'projects.portal.link.update',
        { portalLinkId: defaultLink.id, showPaymentStrip: true },
        { actor: asUser(projectOwnerMember), orgId, idempotencyKey: randomUUID() },
      ),
      'FORBIDDEN',
      403,
    );
    await expectErrorCode(
      rt.execute(
        'projects.portal.link.update',
        { portalLinkId: defaultLink.id, paymentBankAccountId: vcbBankId },
        { actor: asUser(projectOwnerMember), orgId, idempotencyKey: randomUUID() },
      ),
      'FORBIDDEN',
      403,
    );

    // Project owner (member role) CAN toggle showRetainerStatement and allowHandoverCsat; plain member CANNOT.
    await expectErrorCode(
      rt.execute(
        'projects.portal.link.update',
        { portalLinkId: defaultLink.id, allowHandoverCsat: true },
        { actor: asUser(plainMember), orgId, idempotencyKey: randomUUID() },
      ),
      'FORBIDDEN',
      403,
    );
    const updatedByProjOwner = await rt.execute<ProjectPortalLinkMutateResult>(
      'projects.portal.link.update',
      { portalLinkId: defaultLink.id, showRetainerStatement: true, allowHandoverCsat: true },
      { actor: asUser(projectOwnerMember), orgId, idempotencyKey: randomUUID() },
    );
    expect(updatedByProjOwner.link.showRetainerStatement).toBe(true);
    expect(updatedByProjOwner.link.allowHandoverCsat).toBe(true);
    expect(updatedByProjOwner.link.showPaymentStrip).toBe(false);

    // Once an admin enables paymentStrip on a link created by a non-admin member, the non-admin creator
    // cannot strip allowedEmails or rotate the capability token (403 FORBIDDEN).
    const { link: memberLink } = await createPortalLink({
      actor: plainMember,
      projectId,
      label: 'Portal Member Co Thanh Toan',
      allowedEmails: ['client-pay@w35a.test'],
    });
    await rt.execute<ProjectPortalLinkMutateResult>(
      'projects.portal.link.update',
      { portalLinkId: memberLink.id, showPaymentStrip: true, paymentBankAccountId: vcbBankId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await expectErrorCode(
      rt.execute(
        'projects.portal.link.update',
        { portalLinkId: memberLink.id, allowedEmails: [] },
        { actor: asUser(plainMember), orgId, idempotencyKey: randomUUID() },
      ),
      'FORBIDDEN',
      403,
    );
    await expectErrorCode(
      rt.execute(
        'projects.portal.link.rotate',
        { portalLinkId: memberLink.id, tokenHash: tokenSha256(randomBytes(32).toString('base64url')) },
        { actor: asUser(plainMember), orgId, idempotencyKey: randomUUID() },
      ),
      'FORBIDDEN',
      403,
    );
  });

  it('serves VietQR cash-collection strip with safe URL sanitization, Finance OFF stripping, and client-safe retainer statement', async () => {
    const vcbBankId = (
      await admin((c) =>
        c.query<{ id: string }>(
          `SELECT id FROM ludy_finance.bank_account_number WHERE org_id = $1 AND account_number = '0011223344' LIMIT 1`,
          [orgId],
        ),
      )
    ).rows[0]!.id;

    // Configure retainer on the project.
    const todayVn = vietnamToday();
    const currentWindow = resolveRetainerPeriodWindow(todayVn, 'monthly');
    await rt.execute(
      'projects.retainer.update_config',
      {
        projectId,
        cadence: 'monthly',
        hoursCap: '40',
        rolloverMode: 'carry_unused',
        rolloverCapHours: '10',
        autoRollover: true,
        renewalOn: currentWindow.endOn,
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    // Create milestones:
    // 1) VND invoiced partially collected with safe https:// Tingee payment intent (also retainer cycle!)
    // 2) USD accepted with malicious javascript: paymentUrl (must yield vietQrPayload: null and paymentUrl: null)
    // 3) VND collected (remaining = 0 -> vietQrPayload: null)
    // 4) Internal unbilled milestone (billing_status = 'none' -> excluded from paymentStrip)
    const msVnd = (
      await rt.execute<{ milestone: { id: string } }>(
        'projects.milestone.create',
        {
          projectId,
          name: `Dot 1 Retainer ${currentWindow.periodKey}`,
          billableAmount: '15000000',
          billingCurrency: 'VND',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).milestone.id;

    const msUsd = (
      await rt.execute<{ milestone: { id: string } }>(
        'projects.milestone.create',
        {
          projectId,
          name: 'Dot 2 USD',
          billableAmount: '1200',
          billingCurrency: 'USD',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).milestone.id;

    const msCollected = (
      await rt.execute<{ milestone: { id: string } }>(
        'projects.milestone.create',
        {
          projectId,
          name: 'Dot 0 Da thu du',
          billableAmount: '4000000',
          billingCurrency: 'VND',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).milestone.id;

    const msHidden = (
      await rt.execute<{ milestone: { id: string } }>(
        'projects.milestone.create',
        {
          projectId,
          name: 'Cot moc noi bo chua thanh toan',
          billableAmount: '9000000',
          billingCurrency: 'VND',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).milestone.id;

    const msUnbilledAccepted = (
      await rt.execute<{ milestone: { id: string } }>(
        'projects.milestone.create',
        {
          projectId,
          name: 'Dot 3 Da nghiem thu chua xuat hoa don',
          billableAmount: '8000000',
          billingCurrency: 'VND',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).milestone.id;

    const safeIntentId = randomUUID();
    const badUrlIntentId = randomUUID();

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_finance.payment_collection_intent
          (org_id, id, legal_entity_id, provider, reference_kind, reference_id, amount, paid_amount, currency, status, payment_url, qr_data, virtual_account_number, bank_code, expires_at)
         VALUES
          ($1, $2, $3, 'tingee', 'invoice', 'HD-2027-001', 15000000.0000, 5000000.0000, 'VND', 'partial', 'https://pay.ludy.example/p/safe-1', '000201010212TINGEEQR', '9638881234', 'VCB', now() + interval '7 days'),
          ($1, $4, $3, 'sandbox', 'invoice', 'INV-USD-2', 1200.0000, 0.0000, 'VND', 'pending', 'javascript:alert(1)', NULL, NULL, NULL, now() + interval '7 days')`,
        [orgId, safeIntentId, defaultEntityId, badUrlIntentId],
      );

      await c.query(
        `UPDATE ludy_projects.project_milestone
            SET billing_status = 'partially_collected',
                billing_due_on = $2::date,
                billed_amount = 15000000.0000,
                collected_amount = 5000000.0000,
                invoice_ref = 'HD-2027-001',
                payment_intent_id = $3,
                retainer_period_key = $4,
                retainer_period_start_on = $5::date,
                retainer_period_end_on = $6::date,
                retainer_hours_cap_snapshot = 40.00,
                retainer_carry_in_hours = 5.00
          WHERE org_id = $1 AND id = $7`,
        [orgId, currentWindow.endOn, safeIntentId, currentWindow.periodKey, currentWindow.startOn, currentWindow.endOn, msVnd],
      );

      await c.query(
        `UPDATE ludy_projects.project_milestone
            SET billing_status = 'invoiced',
                billed_amount = 1200.0000,
                collected_amount = 0.0000,
                invoice_ref = 'USD-002',
                payment_intent_id = $2
          WHERE org_id = $1 AND id = $3`,
        [orgId, badUrlIntentId, msUsd],
      );

      await c.query(
        `UPDATE ludy_projects.project_milestone
            SET billing_status = 'collected',
                billed_amount = 4000000.0000,
                collected_amount = 4000000.0000,
                invoice_ref = 'HD-2027-000'
          WHERE org_id = $1 AND id = $2`,
        [orgId, msCollected],
      );

      await c.query(
        `UPDATE ludy_projects.project_milestone
            SET billing_status = 'accepted',
                billed_amount = NULL,
                collected_amount = 0.0000
          WHERE org_id = $1 AND id = $2`,
        [orgId, msUnbilledAccepted],
      );
    });

    // Log 36h (2160 min) billable + 10h (600 min) non-billable inside the retainer cycle.
    // Non-billable time and internal notes must NEVER leak into retainerStatement.
    await rt.execute(
      'projects.time.log',
      {
        projectId,
        startedAt: `${currentWindow.startOn}T09:00:00+07:00`,
        durationMinutes: 2160,
        billable: true,
        note: 'Cong viec tinh phi bi mat noi bo',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'projects.time.log',
      {
        projectId,
        startedAt: `${currentWindow.startOn}T14:00:00+07:00`,
        durationMinutes: 600,
        billable: false,
        note: 'Internal labor cost secret 450000 VND/hr',
      },
      { actor: asUser(plainMember), orgId, idempotencyKey: randomUUID() },
    );

    const { token } = await createPortalLink({
      projectId,
      label: 'Portal Day Du 35A',
      showPaymentStrip: true,
      paymentBankAccountId: vcbBankId,
      showRetainerStatement: true,
      allowHandoverCsat: true,
    });

    const resp = await postPortalView(app, token);
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as ProjectPortalPublicView;
    expect(body.requiresEmailOtp).toBe(false);
    if (body.requiresEmailOtp) throw new Error('expected open view');

    // Verify Payment Strip.
    expect(body.paymentStrip).not.toBeNull();
    const strip = body.paymentStrip!;
    expect(strip.currency).toBe('VND');
    expect(strip.bankAccount).toEqual({
      bankCode: 'VCB',
      bankName: 'Vietcombank',
      accountNumber: '0011223344',
      vietQrSupported: true,
    });
    expect(strip.totalBilledAmount).toBe('19000000');
    expect(strip.totalCollectedAmount).toBe('9000000');
    expect(strip.totalRemainingAmount).toBe('10000000');
    expect(strip.milestones.map((m) => m.milestoneId)).not.toContain(msHidden);
    expect(strip.milestones).toHaveLength(4);

    const vndItem = strip.milestones.find((m) => m.milestoneId === msVnd)!;
    expect(vndItem.remainingAmount).toBe('10000000');
    expect(vndItem.vietQrMemo).toBe(buildPortalVietQrMemo('HD-2027-001', msVnd));
    expect(vndItem.vietQrMemo).toBe('LDYHD2027001');
    expect(vndItem.vietQrPayload).toBe(
      vietQrForBank('VCB', {
        accountNumber: '0011223344',
        amount: '10000000',
        memo: 'LDYHD2027001',
      }),
    );
    expect(vndItem.paymentUrl).toBe('https://pay.ludy.example/p/safe-1');
    expect(vndItem.paymentIntent).toMatchObject({
      status: 'partial',
      amount: '15000000',
      paidAmount: '5000000',
      paymentUrl: 'https://pay.ludy.example/p/safe-1',
      qrData: null,
      virtualAccountNumber: '9638881234',
      bankCode: 'VCB',
    });

    const usdItem = strip.milestones.find((m) => m.milestoneId === msUsd)!;
    expect(usdItem.vietQrPayload).toBeNull();
    expect(usdItem.vietQrMemo).toBeNull();
    expect(usdItem.paymentUrl).toBeNull();
    expect(usdItem.paymentIntent?.paymentUrl).toBeNull();

    const collectedItem = strip.milestones.find((m) => m.milestoneId === msCollected)!;
    expect(collectedItem.remainingAmount).toBe('0');
    expect(collectedItem.vietQrPayload).toBeNull();
    expect(collectedItem.vietQrMemo).toBeNull();

    // Unbilled accepted milestone has billedAmount = 0 and never emits VietQR payment instructions.
    const unbilledItem = strip.milestones.find((m) => m.milestoneId === msUnbilledAccepted)!;
    expect(unbilledItem.billedAmount).toBe('0');
    expect(unbilledItem.remainingAmount).toBe('0');
    expect(unbilledItem.vietQrPayload).toBeNull();
    expect(unbilledItem.vietQrMemo).toBeNull();

    // Reconcile Finance intent paid_amount / paid status immediately before async milestone sync.
    await admin((c) =>
      c.query(
        `UPDATE ludy_finance.payment_collection_intent
            SET status = 'paid', paid_amount = 15000000.0000
          WHERE org_id = $1 AND id = $2`,
        [orgId, safeIntentId],
      ),
    );
    try {
      const paidResp = await postPortalView(app, token);
      expect(paidResp.status).toBe(200);
      const paidBody = (await paidResp.json()) as ProjectPortalPublicView;
      expect(paidBody.requiresEmailOtp).toBe(false);
      if (!paidBody.requiresEmailOtp) {
        const paidVnd = paidBody.paymentStrip!.milestones.find((m) => m.milestoneId === msVnd)!;
        expect(paidVnd.collectedAmount).toBe('15000000');
        expect(paidVnd.remainingAmount).toBe('0');
        expect(paidVnd.vietQrPayload).toBeNull();
        expect(paidVnd.vietQrMemo).toBeNull();
        expect(paidVnd.paymentUrl).toBeNull();
        expect(paidVnd.paymentIntent?.status).toBe('paid');
        expect(paidVnd.paymentIntent?.paymentUrl).toBeNull();
        expect(paidVnd.paymentIntent?.qrData).toBeNull();
      }
    } finally {
      await admin((c) =>
        c.query(
          `UPDATE ludy_finance.payment_collection_intent
              SET status = 'partial', paid_amount = 5000000.0000
            WHERE org_id = $1 AND id = $2`,
          [orgId, safeIntentId],
        ),
      );
    }

    // Verify fixed-amount intent qrData IS emitted when pending with zero paid/collected amount
    // matching the full remaining balance, and omitted once partially paid.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_finance.payment_collection_intent
            SET status = 'pending', paid_amount = 0.0000
          WHERE org_id = $1 AND id = $2`,
        [orgId, safeIntentId],
      );
      await c.query(
        `UPDATE ludy_projects.project_milestone
            SET billing_status = 'invoiced', collected_amount = 0.0000
          WHERE org_id = $1 AND id = $2`,
        [orgId, msVnd],
      );
    });
    try {
      const pendingResp = await postPortalView(app, token);
      expect(pendingResp.status).toBe(200);
      const pendingBody = (await pendingResp.json()) as ProjectPortalPublicView;
      expect(pendingBody.requiresEmailOtp).toBe(false);
      if (!pendingBody.requiresEmailOtp) {
        const pendingVnd = pendingBody.paymentStrip!.milestones.find((m) => m.milestoneId === msVnd)!;
        expect(pendingVnd.remainingAmount).toBe('15000000');
        expect(pendingVnd.paymentIntent?.status).toBe('pending');
        expect(pendingVnd.paymentIntent?.qrData).toBe('000201010212TINGEEQR');
      }
    } finally {
      await admin(async (c) => {
        await c.query(
          `UPDATE ludy_finance.payment_collection_intent
              SET status = 'partial', paid_amount = 5000000.0000
            WHERE org_id = $1 AND id = $2`,
          [orgId, safeIntentId],
        );
        await c.query(
          `UPDATE ludy_projects.project_milestone
              SET billing_status = 'partially_collected', collected_amount = 5000000.0000
            WHERE org_id = $1 AND id = $2`,
          [orgId, msVnd],
        );
      });
    }

    // Verify Retainer Statement (billable-only, zero internal/non-billable leaks).
    expect(body.retainerStatement).not.toBeNull();
    const retainer = body.retainerStatement!;
    expect(retainer.cadence).toBe('monthly');
    expect(retainer.hoursCap).toBe('40.00');
    expect(retainer.rolloverMode).toBe('carry_unused');
    expect(retainer.rolloverCapHours).toBe('10.00');
    expect(retainer.cycles).toHaveLength(1);
    expect(retainer.cycles[0]).toMatchObject({
      milestoneId: msVnd,
      periodKey: currentWindow.periodKey,
      hoursCap: '40.00',
      carryInHours: '5.00',
      effectiveCapHours: '45.00',
      usedBillableHours: '36.00',
      remainingHours: '9.00',
      overageHours: '0.00',
      burnPct: '80.0',
      burnStatus: 'warning_80',
    });

    const serialized = JSON.stringify({ paymentStrip: strip, retainerStatement: retainer });
    expect(serialized).not.toContain('nonBillable');
    expect(serialized).not.toContain('450000');
    expect(serialized).not.toContain('Internal labor cost secret');
    expect(serialized).not.toContain('Cong viec tinh phi bi mat noi bo');
    expect(serialized).not.toContain(plainMember.email);
    expect(serialized).not.toContain(owner.email);

    // Finance app switched OFF -> bankAccount, paymentIntent, and vietQrPayload are stripped fail-closed.
    await rt.execute(
      'kernel.org.set_app',
      { module: 'finance', enabled: false },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    try {
      const finOffResp = await postPortalView(app, token);
      expect(finOffResp.status).toBe(200);
      const finOffBody = (await finOffResp.json()) as ProjectPortalPublicView;
      expect(finOffBody.requiresEmailOtp).toBe(false);
      if (!finOffBody.requiresEmailOtp) {
        expect(finOffBody.paymentStrip).not.toBeNull();
        expect(finOffBody.paymentStrip!.bankAccount).toBeNull();
        const vndOff = finOffBody.paymentStrip!.milestones.find((m) => m.milestoneId === msVnd)!;
        expect(vndOff.vietQrPayload).toBeNull();
        expect(vndOff.vietQrMemo).toBeNull();
        expect(vndOff.paymentIntent).toBeNull();
        expect(vndOff.paymentUrl).toBeNull();
      }
    } finally {
      await rt.execute(
        'kernel.org.set_app',
        { module: 'finance', enabled: true },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      );
    }
  });

  it('enforces POST /api/projects/portal/csat security, OTP, visibility isolation, rate limits, and recovery workflow', async () => {
    // Create a client-visible milestone (via billing) and an unshared internal milestone.
    const visibleMsId = (
      await admin((c) =>
        c.query<{ id: string }>(
          `SELECT id FROM ludy_projects.project_milestone WHERE org_id = $1 AND project_id = $2 AND invoice_ref = 'HD-2027-001' LIMIT 1`,
          [orgId, projectId],
        ),
      )
    ).rows[0]!.id;

    const unsharedMsId = (
      await admin((c) =>
        c.query<{ id: string }>(
          `SELECT id FROM ludy_projects.project_milestone WHERE org_id = $1 AND project_id = $2 AND billing_status = 'none' LIMIT 1`,
          [orgId, projectId],
        ),
      )
    ).rows[0]!.id;

    // Two portals on the same project: portalA (CSAT enabled) and portalB (CSAT disabled + receives a separate handover pack).
    const { link: linkDisabled, token: tokenDisabled } = await createPortalLink({
      projectId,
      label: 'Portal Tat CSAT',
      allowHandoverCsat: false,
    });
    const { link: linkOpen, token: tokenOpen } = await createPortalLink({
      projectId,
      label: 'Portal Bat CSAT',
      showPaymentStrip: true,
      allowHandoverCsat: true,
    });

    // Generate, approve, and publish handoverPackA to linkOpen, and handoverPackB to linkDisabled.
    const packA = (
      await rt.execute<ProjectHandoverPackMutateResult>(
        'projects.handover_pack.generate_draft',
        { projectId, kind: 'completion' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).pack;
    await rt.execute(
      'projects.handover_pack.approve',
      { projectId, packId: packA.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'projects.handover_pack.publish_to_portal',
      { projectId, packId: packA.id, portalLinkId: linkOpen.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    const packB = (
      await rt.execute<ProjectHandoverPackMutateResult>(
        'projects.handover_pack.generate_draft',
        { projectId, kind: 'retainer_end' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).pack;
    await rt.execute(
      'projects.handover_pack.approve',
      { projectId, packId: packB.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'projects.handover_pack.publish_to_portal',
      { projectId, packId: packB.id, portalLinkId: linkDisabled.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    // 1) Token in URL query string -> 400 PORTAL_QUERY_TOKEN_FORBIDDEN; missing header token (body only) -> opaque 404.
    const queryTokenResp = await postCsat(app, {
      query: `?token=${tokenOpen}`,
      body: { targetKind: 'project', targetId: projectId, rating: 5, authorName: 'Khach A' },
    });
    expect(queryTokenResp.status).toBe(400);
    expect(((await queryTokenResp.json()) as { code: string }).code).toBe('PORTAL_QUERY_TOKEN_FORBIDDEN');

    const missingHdr = await postCsat(app, {
      body: { token: tokenOpen, targetKind: 'project', targetId: projectId, rating: 5, authorName: 'Khach A' },
    });
    expect(missingHdr.status).toBe(404);

    // 2) Portal link with allowHandoverCsat = false -> 403 PORTAL_CSAT_DISABLED.
    const disabledResp = await postCsat(app, {
      token: tokenDisabled,
      body: { targetKind: 'project', targetId: projectId, rating: 5, authorName: 'Khach A' },
    });
    expect(disabledResp.status).toBe(403);
    expect(((await disabledResp.json()) as { code: string }).code).toBe('PORTAL_CSAT_DISABLED');

    // 3) Cross-org project, unshared milestone, and handover pack published to a DIFFERENT portal -> opaque 404.
    for (const badTarget of [
      { targetKind: 'project', targetId: otherOrgProjectId },
      { targetKind: 'project', targetId: privateProjectId },
      { targetKind: 'milestone', targetId: unsharedMsId },
      { targetKind: 'handover_pack', targetId: packB.id },
    ]) {
      const r = await postCsat(app, {
        token: tokenOpen,
        body: { ...badTarget, rating: 5, authorName: 'Khach Probe' },
      });
      expect(r.status).toBe(404);
    }

    // 4) Low rating (<= 3) forces allowTestimonialUse = false & recoveryStatus = 'needs_recovery' even when client passes true.
    const lowResp = await postCsat(app, {
      token: tokenOpen,
      body: {
        targetKind: 'project',
        targetId: projectId,
        rating: 2,
        authorName: 'Anh Minh Khach Hang',
        note: 'Can phan hoi nhanh hon o giai doan nghiem thu',
        allowTestimonialUse: true,
      },
    });
    expect(lowResp.status).toBe(201);
    const lowJson = (await lowResp.json()) as {
      rating: {
        id: string;
        rating: number;
        allowTestimonialUse: boolean;
        tainted: boolean;
        targetKind: string;
        targetId: string;
      };
    };
    expect(lowJson.rating.rating).toBe(2);
    expect(lowJson.rating.allowTestimonialUse).toBe(false);
    expect(lowJson.rating.tainted).toBe(true);
    const lowRatingId = lowJson.rating.id;

    // Duplicate on same (portalLinkId, targetKind, targetId) -> 409 CSAT_ALREADY_SUBMITTED.
    const dupResp = await postCsat(app, {
      token: tokenOpen,
      body: {
        targetKind: 'project',
        targetId: projectId,
        rating: 5,
        authorName: 'Anh Minh Khach Hang',
      },
    });
    expect(dupResp.status).toBe(409);
    expect(((await dupResp.json()) as { code: string }).code).toBe('CSAT_ALREADY_SUBMITTED');

    // 5) High rating (>= 4) on visible milestone & handover pack preserves allowTestimonialUse = true & recoveryStatus = 'none'.
    const msCsatResp = await postCsat(app, {
      token: tokenOpen,
      body: {
        targetKind: 'milestone',
        targetId: visibleMsId,
        rating: 5,
        authorName: 'Chi Lan',
        note: 'Dung han va ro rang',
        allowTestimonialUse: true,
      },
    });
    expect(msCsatResp.status).toBe(201);
    const msCsatJson = (await msCsatResp.json()) as { rating: { id: string; allowTestimonialUse: boolean; rating: number } };
    expect(msCsatJson.rating.rating).toBe(5);
    expect(msCsatJson.rating.allowTestimonialUse).toBe(true);
    const highRatingId = msCsatJson.rating.id;

    const packCsatResp = await postCsat(app, {
      token: tokenOpen,
      body: {
        targetKind: 'handover_pack',
        targetId: packA.id,
        rating: 4,
        authorName: 'Chi Lan',
        allowTestimonialUse: true,
      },
    });
    expect(packCsatResp.status).toBe(201);

    // Public portal view exposes publishedHandoverPacks (only packA, NOT packB) and submitted CSAT ratings without internal fields.
    const viewAfter = await postPortalView(app, tokenOpen);
    expect(viewAfter.status).toBe(200);
    const viewJson = (await viewAfter.json()) as ProjectPortalPublicView;
    expect(viewJson.requiresEmailOtp).toBe(false);
    if (!viewJson.requiresEmailOtp) {
      expect(viewJson.csat).not.toBeNull();
      expect(viewJson.csat!.projectId).toBe(projectId);
      expect(viewJson.csat!.maxRatings).toBe(50);
      expect(viewJson.csat!.publishedHandoverPacks.map((h) => h.id)).toEqual([packA.id]);
      expect(viewJson.csat!.ratings).toHaveLength(3);
      const rawCsat = JSON.stringify(viewJson.csat);
      expect(rawCsat).not.toContain('submitterEmailHash');
      expect(rawCsat).not.toContain('recoveryNote');
    }

    // 6) OTP-gated portal link enforces 401 PORTAL_OTP_REQUIRED until OTP verified, then writes keyed submitter_email_hash.
    const otpClientEmail = 'otp-csat@w35a.test';
    const { link: otpLink, token: otpToken } = await createPortalLink({
      projectId,
      label: 'Portal OTP CSAT',
      allowedEmails: [otpClientEmail],
      allowHandoverCsat: true,
    });
    const unauthOtp = await postCsat(app, {
      token: otpToken,
      body: { targetKind: 'project', targetId: projectId, rating: 5, authorName: 'Khach OTP' },
    });
    expect(unauthOtp.status).toBe(401);
    expect(((await unauthOtp.json()) as { code: string }).code).toBe('PORTAL_OTP_REQUIRED');

    const sentMails: OutboundMail[] = [];
    const mailProvider: MailProvider = {
      name: 'memory_w35a',
      enabled: true,
      sendRetrySafety: 'idempotent',
      send: async (msg) => {
        sentMails.push(msg);
        return { status: 'accepted', providerMessageId: `<${randomUUID()}@w35a.test>` };
      },
    };
    const otpReqResp = await app.request('/api/projects/portal/otp/request', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: otpToken, email: otpClientEmail }),
    });
    expect(otpReqResp.status).toBe(200);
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
    const otpCode = sentMails.at(-1)?.text?.match(/\b(\d{6})\b/)?.[1];
    expect(otpCode).toMatch(/^\d{6}$/);

    const otpVerifyResp = await app.request('/api/projects/portal/otp/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: otpToken, email: otpClientEmail, code: otpCode }),
    });
    expect(otpVerifyResp.status).toBe(200);
    const otpVerifyJson = (await otpVerifyResp.json()) as { sessionToken: string };
    const otpCsatResp = await postCsat(app, {
      token: otpToken,
      sessionHeader: otpVerifyJson.sessionToken,
      body: { targetKind: 'project', targetId: projectId, rating: 5, authorName: 'Khach OTP Verified' },
    });
    expect(otpCsatResp.status).toBe(201);
    const otpHashRow = (
      await admin((c) =>
        c.query<{ submitter_email_hash: string | null }>(
          `SELECT submitter_email_hash FROM ludy_projects.portal_csat_rating
            WHERE org_id = $1 AND portal_link_id = $2`,
          [orgId, otpLink.id],
        ),
      )
    ).rows[0]!;
    expect(otpHashRow.submitter_email_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(otpHashRow.submitter_email_hash).not.toContain(otpClientEmail);

    // 7) Pre-body per-token-hash and per-IP 429 rate limits on POST /api/projects/portal/csat.
    const tightApp = buildHttpApp({ csatSubmitsPerMin: 100, csatTokenSubmitsPerMin: 2 });
    const rlToken = randomBytes(32).toString('base64url');
    const r1 = await postCsat(tightApp, {
      token: rlToken,
      ip: '198.51.100.11',
      body: { targetKind: 'project', targetId: projectId, rating: 5, authorName: 'RL1' },
    });
    const r2 = await postCsat(tightApp, {
      token: rlToken,
      ip: '198.51.100.12',
      body: { targetKind: 'project', targetId: projectId, rating: 5, authorName: 'RL2' },
    });
    const r3 = await postCsat(tightApp, {
      token: rlToken,
      ip: '198.51.100.13',
      body: { targetKind: 'project', targetId: projectId, rating: 5, authorName: 'RL3' },
    });
    expect(r1.status).toBe(404);
    expect(r2.status).toBe(404);
    expect(r3.status).toBe(429);

    const tightIpApp = buildHttpApp({ csatSubmitsPerMin: 1, csatTokenSubmitsPerMin: 100 });
    const ip1 = await postCsat(tightIpApp, {
      token: randomBytes(32).toString('base64url'),
      ip: '198.51.100.99',
      body: { targetKind: 'project', targetId: projectId, rating: 5, authorName: 'IP1' },
    });
    const ip2 = await postCsat(tightIpApp, {
      token: randomBytes(32).toString('base64url'),
      ip: '198.51.100.99',
      body: { targetKind: 'project', targetId: projectId, rating: 5, authorName: 'IP2' },
    });
    expect(ip1.status).toBe(404);
    expect(ip2.status).toBe(429);

    // 8) Authenticated CSAT list & recovery workflow + RBAC + RLS invariants.
    const listed = await rt.query<ProjectPortalCsatListResult>(
      'projects.portal.csat.list',
      { projectId },
      { actor: asUser(owner), orgId },
    );
    expect(listed.summary.totalCount).toBe(4);
    expect(listed.summary.averageRating).toBe('4.00'); // (2 + 5 + 4 + 5) / 4 = 4.00
    expect(listed.summary.needsRecoveryCount).toBe(1);
    expect(listed.summary.testimonialOptInCount).toBe(2);
    expect(listed.ratings[0]!.id).toBe(lowRatingId);
    expect(listed.ratings[0]!.recoveryStatus).toBe('needs_recovery');
    expect('submitterEmailHash' in (listed.ratings[0] as unknown as Record<string, unknown>)).toBe(false);

    // Non-manager plainMember and viewer cannot resolve CSAT recovery -> 403 FORBIDDEN.
    await expectErrorCode(
      rt.execute(
        'projects.portal.csat.resolve',
        { projectId, ratingId: lowRatingId, status: 'acknowledged', recoveryNote: 'Khong co quyen' },
        { actor: asUser(plainMember), orgId, idempotencyKey: randomUUID() },
      ),
      'FORBIDDEN',
      403,
    );

    // High (4-5 star) ratings cannot enter the low-rating recovery workflow -> 422 VALIDATION.
    await expectErrorCode(
      rt.execute(
        'projects.portal.csat.resolve',
        { projectId, ratingId: highRatingId, status: 'acknowledged', recoveryNote: 'Khong ap dung' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'VALIDATION',
      422,
    );

    const acked = await rt.execute<ProjectPortalCsatResolveResult>(
      'projects.portal.csat.resolve',
      { projectId, ratingId: lowRatingId, status: 'acknowledged', recoveryNote: 'Da goi dien xin loi khach hang' },
      { actor: asUser(projectOwnerMember), orgId, idempotencyKey: randomUUID() },
    );
    expect(acked.rating.recoveryStatus).toBe('acknowledged');
    expect(acked.rating.resolvedAt).toBeNull();

    const resolved = await rt.execute<ProjectPortalCsatResolveResult>(
      'projects.portal.csat.resolve',
      { projectId, ratingId: lowRatingId, status: 'resolved', recoveryNote: 'Da khac phuc va khach hang hai long' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(resolved.rating.recoveryStatus).toBe('resolved');
    expect(resolved.rating.resolvedBy).toBe(owner.id);
    expect(resolved.rating.resolvedAt).not.toBeNull();

    // Already resolved rating cannot move backwards to acknowledged -> 409 CONFLICT.
    await expectErrorCode(
      rt.execute(
        'projects.portal.csat.resolve',
        { projectId, ratingId: lowRatingId, status: 'acknowledged' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'CONFLICT',
      409,
    );

    // SQL tainted=true CHECK rejects tainted = false; template guard rejects template project insert.
    await expect(
      admin((c) =>
        c.query(`UPDATE ludy_projects.portal_csat_rating SET tainted = false WHERE org_id = $1 AND id = $2`, [
          orgId,
          lowRatingId,
        ]),
      ),
    ).rejects.toThrow();

    const tpl = await rt.execute<{ templateId: string }>(
      'projects.template.create',
      { name: 'Mau du an 35A', sourceProjectId: projectId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await expect(
      admin((c) =>
        c.query(
          `INSERT INTO ludy_projects.portal_csat_rating
            (org_id, project_id, portal_link_id, target_kind, target_id, rating, author_name)
           VALUES ($1, $2, $3, 'project', $2, 5, 'Template Bad')`,
          [orgId, tpl.templateId, linkOpen.id],
        ),
      ),
    ).rejects.toThrow(/PROJECT_TEMPLATE_FORBIDDEN/i);

    await expect(
      admin((c) =>
        c.query(`UPDATE ludy_projects.project SET is_template = true WHERE org_id = $1 AND id = $2`, [
          orgId,
          projectId,
        ]),
      ),
    ).rejects.toThrow(/template/i);

    // Real sealed agent context reads ZERO rows from portal_csat_rating while system context reads > 0.
    const agentInst = await rt.execute<{ agentId: string; positionId: string }>(
      'kernel.agent.template.install',
      { templateKey: 'finance.chief_accountant', reportsTo: null },
      { actor: asMfa(owner), orgId },
    );
    await rt.execute(
      'kernel.task.create',
      { title: 'Viec cho agent kiem tra RLS CSAT', assigneePositionId: agentInst.positionId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const agentRun = await workerRt.execute<{ runId: string | null }>(
      'kernel.agent.run.start',
      { agentId: agentInst.agentId },
      { actor: { type: 'system', component: 'wave35a-test' }, orgId },
    );
    expect(agentRun.runId).toBeTruthy();

    const rlsProbe = await workerPool.connect().then(async (client) => {
      try {
        await client.query('BEGIN');
        await client.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
        const sysCnt = await client.query<{ cnt: string }>(
          'SELECT count(*)::text AS cnt FROM ludy_projects.portal_csat_rating',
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
        const agentCnt = await client.query<{ cnt: string }>(
          'SELECT count(*)::text AS cnt FROM ludy_projects.portal_csat_rating',
        );
        await client.query('ROLLBACK');
        return {
          sysCount: Number(sysCnt.rows[0]!.cnt),
          agentProjectCount: Number(agentProjects.rows[0]!.cnt),
          agentCount: Number(agentCnt.rows[0]!.cnt),
        };
      } finally {
        client.release();
      }
    });
    expect(rlsProbe.sysCount).toBeGreaterThan(0);
    expect(rlsProbe.agentProjectCount).toBeGreaterThan(0);
    expect(rlsProbe.agentCount).toBe(0);
  });

  it('supports offboarding export (omitting submitter_email_hash), PDPL erasure, and org_purge', async () => {
    const pdplEmail = 'pdpl-csat-person@w35a.test';
    const { token: pdplToken } = await createPortalLink({
      projectId: privateProjectId,
      label: 'Portal PDPL 35A',
      allowHandoverCsat: true,
    });
    const subResp = await postCsat(app, {
      token: pdplToken,
      body: {
        targetKind: 'project',
        targetId: privateProjectId,
        rating: 2,
        authorName: `Anh ${pdplEmail}`,
        note: `Lien he ${pdplEmail} de xu ly`,
      },
    });
    expect(subResp.status).toBe(201);
    const pdplRatingId = ((await subResp.json()) as { rating: { id: string } }).rating.id;

    await rt.execute(
      'projects.portal.csat.resolve',
      { projectId: privateProjectId, ratingId: pdplRatingId, status: 'resolved', recoveryNote: `Da trao doi voi ${pdplEmail}` },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    // Offboarding snapshot includes portal_csat_rating and omits submitter_email_hash.
    const exportRows: Array<Record<string, unknown>> = [];
    await workerRt.stream(
      'kernel.org.export.snapshot',
      { table: 'projects.portal_csat_rating' },
      { actor: { type: 'system', component: 'org-export' }, orgId },
      async (raw) => {
        for (const line of (raw as { lines: string[] }).lines) {
          exportRows.push(JSON.parse(line) as Record<string, unknown>);
        }
      },
    );
    const exported = exportRows.find((r) => r.id === pdplRatingId);
    expect(exported).toBeDefined();
    expect('submitter_email_hash' in exported!).toBe(false);

    // PDPL erasure redacts author_name, note, and recovery_note.
    await rt.execute(
      'kernel.personal_data.erase',
      { value: pdplEmail },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );
    const erased = (
      await admin((c) =>
        c.query<{ author_name: string; note: string | null; recovery_note: string | null }>(
          `SELECT author_name, note, recovery_note FROM ludy_projects.portal_csat_rating WHERE org_id = $1 AND id = $2`,
          [orgId, pdplRatingId],
        ),
      )
    ).rows[0]!;
    expect(erased.author_name).not.toContain(pdplEmail);
    expect(erased.note ?? '').not.toContain(pdplEmail);
    expect(erased.recovery_note ?? '').not.toContain(pdplEmail);

    // Org purge deletes portal_csat_rating cleanly ahead of portal_link on a dedicated offboarding org.
    const purgeOwner = await createPerson('purge-owner');
    const purgeOrgRes = await createOrg(rt, asUser(purgeOwner), 'Cong ty Purge 35A');
    const purgeProj = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Du an Purge 35A', visibility: 'org' },
        { actor: asUser(purgeOwner), orgId: purgeOrgRes.orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;
    const { token: purgeToken } = await createPortalLink({
      targetOrgId: purgeOrgRes.orgId,
      actor: purgeOwner,
      projectId: purgeProj,
      label: 'Cong Purge 35A',
      allowHandoverCsat: true,
    });
    const purgeCsatResp = await postCsat(app, {
      token: purgeToken,
      body: { targetKind: 'project', targetId: purgeProj, rating: 5, authorName: 'Khach Purge 35A' },
    });
    expect(purgeCsatResp.status).toBe(201);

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

    const purgeOutcome = await purgeOrg(workerRt, 30, { ref: purgeOrgRes.orgId, reason: 'Wave 35A purge test' });
    expect(purgeOutcome.kind).toBe('purged');

    const remaining = (
      await admin((c) =>
        c.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM ludy_projects.portal_csat_rating WHERE org_id = $1', [
          purgeOrgRes.orgId,
        ]),
      )
    ).rows[0]!;
    expect(Number(remaining.cnt)).toBe(0);
  });
});
