// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security invariants for Wave 36A Slice 1 (#11031):
//   - Public zero-login magic-link headers (Cache-Control, Referrer-Policy, X-Content-Type-Options, X-Robots-Tag, CSP),
//     query ?token= rejection, safe projection (no orgId / tokenHash / budgetAmount / ipHash / bankInfo), CORS preflight
//   - Uniform opaque 404 parity across invalid/mismatched tokens, unentitled orgs, disabled Projects app,
//     disabled creator, expired links, and private-project creator removal + rotate_link recovery
//   - Magic-byte attachment allowlist (PDF/PNG/JPEG/WEBP/ZIP), HTML/SVG/ELF rejection with zero orphan blobs,
//     multi-file & >10 MiB caps, 5-file pending cap, per-token rate limit (429 + Retry-After)
//   - Authenticated manager attachment download RBAC (401 unauth, 403 member/viewer/extension, 404 cross-org & private outsider, 200 strict headers)
//   - Private project RLS isolation, SQL tainted=true CHECK enforcement, offboarding export secret omission,
//     PDPL erasure across all 3 work-order tables, and ludy_kernel.org_purge blob key deletion.
// Part of the invariant suite: keep self-contained (import only workspace packages/app code under test and ./fixtures/*).
import { randomUUID } from 'node:crypto';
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
  zProjectWorkOrderPublicAttachmentResult,
  zProjectWorkOrderPublicSubmitResult,
  zProjectWorkOrderPublicViewResult,
  type ProjectWorkOrderCreateResult,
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
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { newExtensionToken } from '../../src/auth-extension.ts';
import { createAuthenticator } from '../../src/auth.ts';
import { loadConfig } from '../../src/config.ts';
import { createHttpApp } from '../../src/http.ts';
import { orgPurgeCommand, purgeOrg } from '../../src/org-purge.ts';
import { PROJECT_ATTACHMENT_CSP } from '../../src/project-attachments.ts';
import { RateLimiter } from '../../src/rate-limit.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SECRET = 'test-only-jwt-secret-wave36a-inv-work-orders-0123456789';
const ISSUER = 'https://issuer.wave36a-inv.test';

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
const PDF_BYTES = enc.encode('%PDF-1.4\n% Wave 36A Invariant Deliverable\n%%EOF\n');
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

function extractToken(magicUrl: string | null): string {
  expect(magicUrl).toBeTruthy();
  expect(magicUrl!.startsWith(PROJECT_WORK_ORDER_PAGE_PREFIX)).toBe(true);
  const token = magicUrl!.slice(PROJECT_WORK_ORDER_PAGE_PREFIX.length);
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  return token;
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

suite('invariant (#11031): project work-order public edge, private RLS, tainted CHECK, PDPL erasure, and org purge', () => {
  const dbName = `ludy_inv_w36a_wo_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let rtUnentitled: Runtime;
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
  let orgSlug = '';
  let otherOrgId = '';
  let otherOrgSlug = '';
  let projectId = '';
  let privateProjectId = '';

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
    workOrderAttachmentDeletesPerMin?: number;
    workOrderTokenAttachmentDeletesPerMin?: number;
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
        workOrderAttachmentDeletes: new RateLimiter({
          perMinute: over?.workOrderAttachmentDeletesPerMin ?? 1000,
        }),
        workOrderTokenAttachmentDeletes: new RateLimiter({
          perMinute: over?.workOrderTokenAttachmentDeletesPerMin ?? 1000,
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

  async function deleteWorkOrderAttachment(
    targetApp: ReturnType<typeof createHttpApp>,
    params: {
      attachmentId: string;
      headerToken?: string;
      query?: string;
      ip?: string;
    },
  ) {
    const headers: Record<string, string> = {};
    if (params.headerToken !== undefined) headers[WORK_ORDER_TOKEN_HEADER] = params.headerToken;
    if (params.ip !== undefined) headers['x-forwarded-for'] = params.ip;
    return targetApp.request(
      `/api/projects/work-order/attachments/${params.attachmentId}${params.query ?? ''}`,
      {
        method: 'DELETE',
        headers,
      },
    );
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
          inboundDomain: 'in.w36a-inv.test',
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
          inboundDomain: 'in.w36a-inv.test',
          apps: { shipped: shippedFull, deployment: shippedFull, entitlements: async () => [] },
        }),
        ...financeQueries,
        ...projectsQueries,
      ],
    });
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, orgPurgeCommand({ store }), ...financeCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.w36a-inv.test' }), ...financeQueries, ...projectsQueries],
    });

    owner = await createPerson('owner');
    projectOwnerMember = await createPerson('proj-owner');
    plainMember = await createPerson('member');
    viewer = await createPerson('viewer');
    outsider = await createPerson('outsider');
    otherOrgOwner = await createPerson('other-owner');

    const createdOrg = await createOrg(rt, asUser(owner), 'Cong ty Agency Invariant 36A');
    orgId = createdOrg.orgId;
    const createdOtherOrg = await createOrg(rt, asUser(otherOrgOwner), 'Cong ty Khac Inv 36A');
    otherOrgId = createdOtherOrg.orgId;

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES
          ($1, $2, 'member'),
          ($1, $3, 'member'),
          ($1, $4, 'viewer'),
          ($1, $5, 'member')`,
        [orgId, projectOwnerMember.id, plainMember.id, viewer.id, outsider.id],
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
          ownerUserId: projectOwnerMember.id,
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;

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

  it('enforces public zero-login security headers, safe projection, CORS preflight, opaque 404 gates, magic-byte attachment allowlist, rollback, rate limits, and authenticated download guards', async () => {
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
    expect(viewBody.orgName).toBe('Cong ty Agency Invariant 36A');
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

    // Public submit rejects non-https deliverable URLs (javascript:, http://) and >4 decimal places.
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
    const badDecimalRes = await postWorkOrderSubmit(app, {
      headerToken: token,
      body: { claimedAmount: '0.00001' },
    });
    expect(badDecimalRes.status).toBe(422);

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

    // Public view after submit hides raw bank_info and sets workOrder.canSubmit=false.
    const viewAfterSub = await (await postWorkOrderView(app, { headerToken: token })).json();
    expect(zProjectWorkOrderPublicViewResult.safeParse(viewAfterSub).success).toBe(true);
    expect(viewAfterSub.workOrder.canSubmit).toBe(false);
    expect('bankInfo' in viewAfterSub.submissions[0]).toBe(false);
    expect('bank_info' in viewAfterSub.submissions[0]).toBe(false);

    // Second submit while already submitted returns 409 conflict.
    const dupSubmitRes = await postWorkOrderSubmit(app, {
      headerToken: token,
      body: { claimedAmount: '4000000' },
    });
    expect(dupSubmitRes.status).toBe(409);

    // Request revision + submit round 2 with changed claimedAmount: omitting acceptedAmount on accept is refused 422.
    await rt.execute<ProjectWorkOrderMutateResult>(
      'projects.work_order.request_revision',
      {
        projectId,
        workOrderId: woId,
        decisionNote: 'Can chinh lai mau chu tren banner 2',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const submit2Res = await postWorkOrderSubmit(app, {
      headerToken: token,
      body: {
        claimedAmount: '4200000',
        deliveryNote: 'Da chinh mau chu va xuat lai file',
        submitterName: 'Tran Thiet Ke',
      },
    });
    expect(submit2Res.status).toBe(201);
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

  it('enforces private project RLS, rotate_link creator-access recovery, SQL tainted=true CHECK, offboarding export omission, PDPL erasure across all 3 tables, and ludy_kernel.org_purge blob key deletion', async () => {
    const pdplEmail = `pdpl-wo-${randomUUID().slice(0, 8)}@example.test`;
    // Private project owner (role 'member') creates a work order -> magic link is live.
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
      { actor: asUser(projectOwnerMember), orgId },
    );
    const privWoId = privCreated.workOrder.id;
    let privToken = extractToken(privCreated.magicUrl);
    expect((await postWorkOrderView(app, { headerToken: privToken })).status).toBe(200);

    // Transfer private project ownership to org owner and remove original creator from private project.
    // The existing magic link immediately stops working (404), and rotate_link by org owner rebinds created_by and restores access.
    await rt.execute(
      'projects.project.set_owner',
      { projectId: privateProjectId, ownerUserId: owner.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'projects.member.remove',
      { projectId: privateProjectId, userId: projectOwnerMember.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect((await postWorkOrderView(app, { headerToken: privToken })).status).toBe(404);

    const recovered = await rt.execute<ProjectWorkOrderRotateLinkResult>(
      'projects.work_order.rotate_link',
      { projectId: privateProjectId, workOrderId: privWoId },
      { actor: asUser(owner), orgId },
    );
    privToken = extractToken(recovered.magicUrl);
    expect((await postWorkOrderView(app, { headerToken: privToken })).status).toBe(200);

    const privUp = await postWorkOrderAttachment(app, {
      token: privToken,
      bytes: PDF_BYTES,
      filename: `file ${pdplEmail} final.pdf`,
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
        invoiceRef: `INV ${pdplEmail}`,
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

  it('enforces DELETE /api/projects/work-order/attachments/:id security gates, CORS preflight, cross-work-order & cross-org isolation, and rate limits (#11080)', async () => {
    const wo1 = await rt.execute<ProjectWorkOrderCreateResult>(
      'projects.work_order.create',
      {
        projectId,
        vendorName: 'Vendor One',
        vendorKind: 'person',
        title: 'Work order 1 delete isolation',
        agreedAmount: '1500000',
      },
      { actor: asUser(owner), orgId },
    );
    const wo2 = await rt.execute<ProjectWorkOrderCreateResult>(
      'projects.work_order.create',
      {
        projectId,
        vendorName: 'Vendor Two',
        vendorKind: 'person',
        title: 'Work order 2 delete isolation',
        agreedAmount: '1500000',
      },
      { actor: asUser(owner), orgId },
    );
    const otherProjId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Other Org Delete Iso Project', visibility: 'org' },
        { actor: asUser(otherOrgOwner), orgId: otherOrgId, idempotencyKey: randomUUID() },
      )
    ).projectId;
    const otherWo = await rt.execute<ProjectWorkOrderCreateResult>(
      'projects.work_order.create',
      {
        projectId: otherProjId,
        vendorName: 'Other Org Vendor',
        vendorKind: 'person',
        title: 'Other org work order',
        agreedAmount: '1500000',
      },
      { actor: asUser(otherOrgOwner), orgId: otherOrgId },
    );

    const token1 = extractToken(wo1.magicUrl);
    const token2 = extractToken(wo2.magicUrl);
    const otherToken = extractToken(otherWo.magicUrl);

    const up1 = await postWorkOrderAttachment(app, { token: token1, bytes: PDF_BYTES, filename: 'wo1.pdf' });
    expect(up1.status).toBe(201);
    const att1Id = (await up1.json()).attachment.id as string;

    const up2 = await postWorkOrderAttachment(app, { token: token2, bytes: PDF_BYTES, filename: 'wo2.pdf' });
    expect(up2.status).toBe(201);
    const att2Id = (await up2.json()).attachment.id as string;

    const upOther = await postWorkOrderAttachment(app, {
      token: otherToken,
      bytes: PDF_BYTES,
      filename: 'other.pdf',
    });
    expect(upOther.status).toBe(201);
    const attOtherId = (await upOther.json()).attachment.id as string;

    // Query string token is rejected 400.
    expect(
      (
        await deleteWorkOrderAttachment(app, {
          attachmentId: att1Id,
          headerToken: token1,
          query: `?token=${token1}`,
        })
      ).status,
    ).toBe(400);

    // Split-origin CORS preflight allows DELETE and x-work-order-token.
    const preflight = await app.request(`/api/projects/work-order/attachments/${att1Id}`, {
      method: 'OPTIONS',
      headers: {
        origin: 'https://app.ludy.vn',
        'access-control-request-method': 'DELETE',
        'access-control-request-headers': WORK_ORDER_TOKEN_HEADER,
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-methods')).toContain('DELETE');
    expect((preflight.headers.get('access-control-allow-headers') ?? '').toLowerCase()).toContain(
      WORK_ORDER_TOKEN_HEADER,
    );

    // Missing or invalid token (even with non-UUID id) returns uniform opaque 404 WORK_ORDER_LINK_INVALID.
    for (const bad of [
      { attachmentId: att1Id },
      { attachmentId: att1Id, headerToken: 'B'.repeat(43) },
      { attachmentId: 'not-a-uuid', headerToken: 'B'.repeat(43) },
    ]) {
      const r = await deleteWorkOrderAttachment(app, bad);
      expect(r.status).toBe(404);
      expect((await r.json()).code).toBe('WORK_ORDER_LINK_INVALID');
    }

    // Unentitled org -> uniform opaque 404 WORK_ORDER_LINK_INVALID, blob untouched.
    const unentitledApp = buildHttpApp({ targetRuntime: rtUnentitled });
    const unentRes = await deleteWorkOrderAttachment(unentitledApp, {
      attachmentId: att1Id,
      headerToken: token1,
    });
    expect(unentRes.status).toBe(404);
    expect((await unentRes.json()).code).toBe('WORK_ORDER_LINK_INVALID');
    expect(store.blobs.has(`projects/${orgId}/${att1Id}`)).toBe(true);

    // Projects app switched OFF -> uniform opaque 404 WORK_ORDER_LINK_INVALID, blob untouched.
    await rt.execute(
      'kernel.org.set_app',
      { module: 'projects', enabled: false },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );
    try {
      const offRes = await deleteWorkOrderAttachment(app, {
        attachmentId: att1Id,
        headerToken: token1,
      });
      expect(offRes.status).toBe(404);
      expect((await offRes.json()).code).toBe('WORK_ORDER_LINK_INVALID');
      expect(store.blobs.has(`projects/${orgId}/${att1Id}`)).toBe(true);
    } finally {
      await rt.execute(
        'kernel.org.set_app',
        { module: 'projects', enabled: true },
        { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
      );
    }

    // Cross-work-order (same org), cross-org, nonexistent UUID, and malformed UUID all return identical 404 without deleting anything.
    for (const targetId of [att2Id, attOtherId, randomUUID(), 'not-a-uuid']) {
      const r = await deleteWorkOrderAttachment(app, {
        attachmentId: targetId,
        headerToken: token1,
      });
      expect(r.status).toBe(404);
      expect((await r.json()).code).toBe('PROJECT_WORK_ORDER_ATTACHMENT_NOT_FOUND');
    }
    expect(store.blobs.has(`projects/${orgId}/${att2Id}`)).toBe(true);
    expect(store.blobs.has(`projects/${otherOrgId}/${attOtherId}`)).toBe(true);

    // Tight per-token-hash rate limit -> 429 + retry-after without deleting target attachment on blocked call.
    const tightDeleteApp = buildHttpApp({
      workOrderAttachmentDeletesPerMin: 100,
      workOrderTokenAttachmentDeletesPerMin: 1,
    });
    const rl1 = await deleteWorkOrderAttachment(tightDeleteApp, {
      attachmentId: randomUUID(),
      headerToken: token1,
      ip: '198.51.100.91',
    });
    expect(rl1.status).toBe(404);
    const rl2 = await deleteWorkOrderAttachment(tightDeleteApp, {
      attachmentId: att1Id,
      headerToken: token1,
      ip: '198.51.100.91',
    });
    expect(rl2.status).toBe(429);
    expect(Number(rl2.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(store.blobs.has(`projects/${orgId}/${att1Id}`)).toBe(true);

    // Valid DELETE removes att1Id and its blob cleanly, then revoked link fails opaque 404.
    const okDel = await deleteWorkOrderAttachment(app, {
      attachmentId: att1Id,
      headerToken: token1,
    });
    expect(okDel.status).toBe(200);
    expect(await okDel.json()).toEqual({ ok: true, id: att1Id });
    expect(store.blobs.has(`projects/${orgId}/${att1Id}`)).toBe(false);

    await rt.execute<ProjectWorkOrderMutateResult>(
      'projects.work_order.revoke_link',
      { projectId, workOrderId: wo2.workOrder.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const revokedDel = await deleteWorkOrderAttachment(app, {
      attachmentId: att2Id,
      headerToken: token2,
    });
    expect(revokedDel.status).toBe(404);
    expect((await revokedDel.json()).code).toBe('WORK_ORDER_LINK_INVALID');
    expect(store.blobs.has(`projects/${orgId}/${att2Id}`)).toBe(true);
  });
});
