// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained HTTP edge security invariants for Wave 45B Slice 1 (#13145):
// Client Portal RFI & Submittal sign-off decision via POST /api/projects/portal/rfi-submittal/decide.
//
// Invariants enforced:
//   1. Token MUST arrive in the x-portal-token header (never URL query -> 400 PORTAL_QUERY_TOKEN_FORBIDDEN;
//      missing or malformed header -> uniform opaque 404).
//   2. Per-IP and pre-body per-token-hash rate limits return 429 RATE_LIMITED with Retry-After before
//      request body parsing or database queries.
//   3. Enforces org_app_on(projects) + billing entitlement -> uniform opaque 404 when unentitled or disabled.
//   4. Enforces visibility, status, and scope: hidden (portal_visible = false), draft, sibling-project,
//      cross-org, revoked-link, and expired-link targets return uniform opaque 404; portal_decision_allowed = false
//      returns 403 PROJECT_RFI_SUBMITTAL_PORTAL_DECISION_FORBIDDEN.
//   5. Enforces email OTP gate (401 PORTAL_OTP_REQUIRED without verified session or with wrong-token session;
//      200 with Cache-Control: no-store and Referrer-Policy: no-referrer after verified OTP session).
//   6. Enforces optimistic concurrency (409 PROJECT_RFI_SUBMITTAL_STALE) and single-decision replay protection
//      (409 PROJECT_RFI_SUBMITTAL_ALREADY_DECIDED), recording tainted = true append-only portal_decision entries.
//
// Part of the invariant suite: keep self-contained (import only workspace packages, app code under test, and ./fixtures/*).
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  PORTAL_SESSION_HEADER,
  PORTAL_TOKEN_HEADER,
  type ProjectPortalLinkMutateResult,
  type ProjectPortalRfiSubmittalDecideResult,
  type ProjectRfiSubmittalMutateResult,
} from '@ludy/kernel-contract';
import {
  contentGeneration,
  Runtime,
  sha256Hex,
  type BlobStore,
  type UserActor,
} from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { createAuthenticator } from '../../src/auth.ts';
import { loadConfig } from '../../src/config.ts';
import { createHttpApp } from '../../src/http.ts';
import {
  derivePortalSessionKey,
  mintPortalSessionCookie,
} from '../../src/projects-portal.ts';
import { RateLimiter } from '../../src/rate-limit.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SECRET = 'test-only-jwt-secret-inv-w45b-portal-rfi-0123456789abcdef';
const ISSUER = 'https://issuer.inv-w45b-prfi.test';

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

suite('invariant (#13145): Client Portal RFI & Submittal decision HTTP edge security, OTP, scope, and rate limits', () => {
  const dbName = `ludy_inv_w45b_prfi_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let appPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let unentitledRt: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  let appUnentitled: ReturnType<typeof createHttpApp>;
  let sessionKey: Buffer;
  const store = new MemoryStore();

  type Person = { id: string; subject: string; email: string };
  let owner: Person;
  let otherOrgOwner: Person;
  let orgId = '';
  let otherOrgId = '';
  let projectId = '';
  let siblingProjectId = '';
  let otherOrgProjectId = '';

  let openToken = '';
  let otpToken = '';
  let otpLinkId = '';
  let otpLinkExpiresAt = '';
  const otpEmail = 'khach-hang-inv-rfi@example.test';

  const asUser = (who: Person): UserActor => ({
    type: 'user',
    userId: who.id,
    aal: 'aal1',
    sessionId: randomUUID(),
  });

  const exec = <T>(who: Person, command: string, input: unknown, targetOrg = orgId) =>
    rt.execute<T>(command, input, { actor: asUser(who), orgId: targetOrg, idempotencyKey: randomUUID() });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function createPerson(tag: string): Promise<Person> {
    const subject = randomUUID();
    const email = `${tag}-${randomUUID().slice(0, 8)}@inv-w45b-prfi.test`;
    const id = await upsertIdentity(db, {
      issuer: ISSUER,
      subject,
      email,
      name: `User ${tag}`,
    });
    return { id, subject, email };
  }

  async function createPortalLink(opts: {
    targetProjectId: string;
    label: string;
    allowedEmails?: string[];
  }): Promise<{ token: string; id: string; expiresAt: string }> {
    const token = randomBytes(32).toString('base64url');
    const created = await exec<ProjectPortalLinkMutateResult>(owner, 'projects.portal.link.create', {
      projectId: opts.targetProjectId,
      label: opts.label,
      tokenHash: tokenSha256(token),
      expiresInDays: 30,
      ...(opts.allowedEmails ? { allowedEmails: opts.allowedEmails } : {}),
    });
    return {
      token,
      id: created.link.id,
      expiresAt: created.link.expiresAt,
    };
  }

  function buildHttpApp(opts?: {
    runtime?: Runtime;
    rfiSubmittalDecidesPerMin?: number;
    rfiSubmittalTokenDecidesPerMin?: number;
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
      runtime: opts?.runtime ?? rt,
      store,
      authenticate: createAuthenticator(config, db),
      pool: appPool,
      aiEnabled: false,
      portalLimits: {
        rfiSubmittalDecides: new RateLimiter({ perMinute: opts?.rfiSubmittalDecidesPerMin ?? 1000 }),
        rfiSubmittalTokenDecides: new RateLimiter({ perMinute: opts?.rfiSubmittalTokenDecidesPerMin ?? 1000 }),
      },
    });
  }

  async function postDecide(
    targetApp: ReturnType<typeof createHttpApp>,
    opts: {
      token?: string;
      query?: string;
      body?: unknown;
      sessionHeader?: string;
      ip?: string;
    },
  ): Promise<Response> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-forwarded-for': opts.ip ?? '203.0.113.45',
    };
    if (opts.token !== undefined) headers[PORTAL_TOKEN_HEADER] = opts.token;
    if (opts.sessionHeader !== undefined) headers[PORTAL_SESSION_HEADER] = opts.sessionHeader;
    const rawBody = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body ?? {});
    return targetApp.request(`/api/projects/portal/rfi-submittal/decide${opts.query ?? ''}`, {
      method: 'POST',
      headers,
      body: rawBody,
    });
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN! });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const u = new URL(ADMIN!);
    u.pathname = `/${dbName}`;
    adminUrl = u.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'inv-app-pw', ludy_worker: 'inv-worker-pw' });

    const appU = new URL(adminUrl);
    appU.username = 'ludy_app';
    appU.password = 'inv-app-pw';
    appUrl = appU.toString();

    appPool = createPool({ connectionString: appUrl, max: 6 });
    db = createDb(appPool);

    const shipped = ['kernel', 'projects'] as const;
    const registry = {
      commands: [...buildKernelCommands({ shippedModules: shipped }), ...projectsCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: {
            shipped,
            deployment: shipped,
            entitlements: async () => ['full'],
          },
        }),
        ...projectsQueries,
      ],
    };
    rt = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      stepUp: 'required',
      entitlements: async () => ['full'],
    }).register(registry);
    unentitledRt = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      stepUp: 'required',
      entitlements: async () => [],
    }).register(registry);

    sessionKey = derivePortalSessionKey(undefined, SECRET);
    app = buildHttpApp({ runtime: rt });
    appUnentitled = buildHttpApp({ runtime: unentitledRt });

    owner = await createPerson('owner');
    otherOrgOwner = await createPerson('other');

    orgId = (await createOrg(rt, asUser(owner), 'Cong ty Inv W45B Portal')).orgId;
    otherOrgId = (await createOrg(rt, asUser(otherOrgOwner), 'Cong ty Khac Inv W45B')).orgId;

    projectId = (
      await exec<{ projectId: string }>(owner, 'projects.project.create', {
        name: 'Du an Chinh Inv W45B',
        visibility: 'org',
      })
    ).projectId;
    siblingProjectId = (
      await exec<{ projectId: string }>(owner, 'projects.project.create', {
        name: 'Du an Anh Em Inv W45B',
        visibility: 'org',
      })
    ).projectId;
    otherOrgProjectId = (
      await exec<{ projectId: string }>(
        otherOrgOwner,
        'projects.project.create',
        { name: 'Du an Org Khac Inv W45B', visibility: 'org' },
        otherOrgId,
      )
    ).projectId;

    const openLink = await createPortalLink({ targetProjectId: projectId, label: 'Portal Open Inv' });
    openToken = openLink.token;

    const otpLink = await createPortalLink({
      targetProjectId: projectId,
      label: 'Portal OTP Inv',
      allowedEmails: [otpEmail],
    });
    otpToken = otpLink.token;
    otpLinkId = otpLink.id;
    otpLinkExpiresAt = otpLink.expiresAt;
  }, 120_000);

  afterAll(async () => {
    await appPool?.end().catch(() => undefined);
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
      await root.end();
    }
  });

  it('rejects query tokens, missing/malformed headers, non-eligible/cross-scope targets, and unentitled orgs with fail-closed statuses', async () => {
    const signable = (
      await exec<ProjectRfiSubmittalMutateResult>(owner, 'projects.rfi_submittal.create', {
        projectId,
        kind: 'rfi',
        title: 'RFI duyet tren portal',
        ballInCourt: 'client',
        portalVisible: true,
        portalDecisionAllowed: true,
      })
    ).item;

    const readOnly = (
      await exec<ProjectRfiSubmittalMutateResult>(owner, 'projects.rfi_submittal.create', {
        projectId,
        kind: 'submittal',
        title: 'Ho so chi xem',
        portalVisible: true,
        portalDecisionAllowed: false,
      })
    ).item;

    const hidden = (
      await exec<ProjectRfiSubmittalMutateResult>(owner, 'projects.rfi_submittal.create', {
        projectId,
        kind: 'rfi',
        title: 'RFI noi bo bi an',
        portalVisible: false,
        portalDecisionAllowed: false,
      })
    ).item;

    const draft = (
      await exec<ProjectRfiSubmittalMutateResult>(owner, 'projects.rfi_submittal.create', {
        projectId,
        kind: 'rfi',
        title: 'RFI nhap',
        status: 'draft',
        portalVisible: true,
        portalDecisionAllowed: false,
      })
    ).item;

    const siblingRfi = (
      await exec<ProjectRfiSubmittalMutateResult>(owner, 'projects.rfi_submittal.create', {
        projectId: siblingProjectId,
        kind: 'rfi',
        title: 'RFI du an anh em',
        ballInCourt: 'client',
        portalVisible: true,
        portalDecisionAllowed: true,
      })
    ).item;

    const otherOrgRfi = (
      await exec<ProjectRfiSubmittalMutateResult>(
        otherOrgOwner,
        'projects.rfi_submittal.create',
        {
          projectId: otherOrgProjectId,
          kind: 'rfi',
          title: 'RFI org khac',
          ballInCourt: 'client',
          portalVisible: true,
          portalDecisionAllowed: true,
        },
        otherOrgId,
      )
    ).item;

    // 1. Token in URL query -> 400 PORTAL_QUERY_TOKEN_FORBIDDEN
    const queryRes = await postDecide(app, {
      query: `?token=${openToken}`,
      body: {
        rfiSubmittalId: signable.id,
        decision: 'approved',
        externalActorName: 'Khach Hang',
        expectedUpdatedAt: signable.updatedAt,
      },
    });
    expect(queryRes.status).toBe(400);
    expect(((await queryRes.json()) as { code: string }).code).toBe('PORTAL_QUERY_TOKEN_FORBIDDEN');

    // 2. Missing or malformed x-portal-token header -> opaque 404
    const missingRes = await postDecide(app, {
      body: {
        rfiSubmittalId: signable.id,
        decision: 'approved',
        externalActorName: 'Khach Hang',
        expectedUpdatedAt: signable.updatedAt,
      },
    });
    expect(missingRes.status).toBe(404);

    const badTokenRes = await postDecide(app, {
      token: 'short-invalid-token',
      body: {
        rfiSubmittalId: signable.id,
        decision: 'approved',
        externalActorName: 'Khach Hang',
        expectedUpdatedAt: signable.updatedAt,
      },
    });
    expect(badTokenRes.status).toBe(404);

    // 3. Unentitled org -> opaque 404
    const unentitledRes = await postDecide(appUnentitled, {
      token: openToken,
      body: {
        rfiSubmittalId: signable.id,
        decision: 'approved',
        externalActorName: 'Khach Hang',
        expectedUpdatedAt: signable.updatedAt,
      },
    });
    expect(unentitledRes.status).toBe(404);

    // 4. Hidden, draft, sibling-project, and cross-org targets -> opaque 404
    for (const target of [hidden, draft, siblingRfi, otherOrgRfi]) {
      const res = await postDecide(app, {
        token: openToken,
        body: {
          rfiSubmittalId: target.id,
          decision: 'approved',
          externalActorName: 'Khach Hang',
          expectedUpdatedAt: target.updatedAt,
        },
      });
      expect(res.status).toBe(404);
    }

    // 5. Read-only portal item (portalDecisionAllowed = false) -> 403
    const forbiddenRes = await postDecide(app, {
      token: openToken,
      body: {
        rfiSubmittalId: readOnly.id,
        decision: 'approved',
        externalActorName: 'Khach Hang',
        expectedUpdatedAt: readOnly.updatedAt,
      },
    });
    expect(forbiddenRes.status).toBe(403);
    expect(((await forbiddenRes.json()) as { code: string }).code).toBe(
      'PROJECT_RFI_SUBMITTAL_PORTAL_DECISION_FORBIDDEN',
    );

    // 6. Stale expectedUpdatedAt -> 409 PROJECT_RFI_SUBMITTAL_STALE
    const staleRes = await postDecide(app, {
      token: openToken,
      body: {
        rfiSubmittalId: signable.id,
        decision: 'approved',
        externalActorName: 'Khach Hang',
        expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
      },
    });
    expect(staleRes.status).toBe(409);
    expect(((await staleRes.json()) as { code: string }).code).toBe('PROJECT_RFI_SUBMITTAL_STALE');

    // 7. Valid decision -> 200 with hardened headers, tainted = true; replay -> 409 ALREADY_DECIDED
    const okRes = await postDecide(app, {
      token: openToken,
      body: {
        rfiSubmittalId: signable.id,
        decision: 'approved',
        externalActorName: 'Chu Dau Tu',
        note: 'Dong y phuong an ky thuat.',
        expectedUpdatedAt: signable.updatedAt,
      },
    });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('cache-control')).toContain('no-store');
    expect(okRes.headers.get('referrer-policy')).toBe('no-referrer');
    const okBody = (await okRes.json()) as ProjectPortalRfiSubmittalDecideResult;
    expect(okBody.entry.tainted).toBe(true);
    expect(okBody.entry.entryKind).toBe('portal_decision');

    const replayRes = await postDecide(app, {
      token: openToken,
      body: {
        rfiSubmittalId: signable.id,
        decision: 'rejected',
        externalActorName: 'Chu Dau Tu',
        expectedUpdatedAt: okBody.rfiSubmittal.updatedAt,
      },
    });
    expect(replayRes.status).toBe(409);
    expect(((await replayRes.json()) as { code: string }).code).toBe('PROJECT_RFI_SUBMITTAL_ALREADY_DECIDED');
  });

  it('enforces email OTP gate, pre-body per-token-hash 429 rate limits, and fails closed on revoked and expired links', async () => {
    const otpRfi = (
      await exec<ProjectRfiSubmittalMutateResult>(owner, 'projects.rfi_submittal.create', {
        projectId,
        kind: 'rfi',
        title: 'RFI yeu cau xac thuc OTP',
        ballInCourt: 'client',
        portalVisible: true,
        portalDecisionAllowed: true,
      })
    ).item;

    // 1. OTP-protected link without session -> 401 PORTAL_OTP_REQUIRED
    const noSessionRes = await postDecide(app, {
      token: otpToken,
      body: {
        rfiSubmittalId: otpRfi.id,
        decision: 'approved',
        externalActorName: 'Khach OTP',
        expectedUpdatedAt: otpRfi.updatedAt,
      },
    });
    expect(noSessionRes.status).toBe(401);
    expect(((await noSessionRes.json()) as { code: string }).code).toBe('PORTAL_OTP_REQUIRED');

    // 2. Session minted for a DIFFERENT portal token -> still 401 PORTAL_OTP_REQUIRED
    const wrongTokenSession = mintPortalSessionCookie(sessionKey, {
      orgId,
      portalLinkId: otpLinkId,
      tokenHash: tokenSha256(openToken),
      emailHash: sha256Hex(otpEmail),
      linkExpiresAt: otpLinkExpiresAt,
    });
    const wrongSessionRes = await postDecide(app, {
      token: otpToken,
      sessionHeader: wrongTokenSession.value,
      body: {
        rfiSubmittalId: otpRfi.id,
        decision: 'approved',
        externalActorName: 'Khach OTP',
        expectedUpdatedAt: otpRfi.updatedAt,
      },
    });
    expect(wrongSessionRes.status).toBe(401);
    expect(((await wrongSessionRes.json()) as { code: string }).code).toBe('PORTAL_OTP_REQUIRED');

    // 3. Valid OTP session for otpToken -> 200 OK
    const validSession = mintPortalSessionCookie(sessionKey, {
      orgId,
      portalLinkId: otpLinkId,
      tokenHash: tokenSha256(otpToken),
      emailHash: sha256Hex(otpEmail),
      linkExpiresAt: otpLinkExpiresAt,
    });
    const verifiedRes = await postDecide(app, {
      token: otpToken,
      sessionHeader: validSession.value,
      body: {
        rfiSubmittalId: otpRfi.id,
        decision: 'approved_with_comments',
        externalActorName: 'Khach OTP',
        note: 'Da xac thuc OTP.',
        expectedUpdatedAt: otpRfi.updatedAt,
      },
    });
    expect(verifiedRes.status).toBe(200);
    expect(verifiedRes.headers.get('cache-control')).toContain('no-store');
    expect(verifiedRes.headers.get('referrer-policy')).toBe('no-referrer');

    // 4. Pre-body per-token-hash 429 rate limit fires BEFORE body parsing (even with oversized invalid body)
    const strictApp = buildHttpApp({ rfiSubmittalDecidesPerMin: 10, rfiSubmittalTokenDecidesPerMin: 1 });
    const rl1 = await postDecide(strictApp, {
      token: openToken,
      ip: '198.51.100.81',
      body: {
        rfiSubmittalId: otpRfi.id,
        decision: 'approved',
        externalActorName: 'Rate Check',
        expectedUpdatedAt: otpRfi.updatedAt,
      },
    });
    expect(rl1.status).toBe(409);

    const rl2 = await postDecide(strictApp, {
      token: openToken,
      ip: '198.51.100.82',
      body: 'not-even-json-and-exceeds-body-check-' + 'x'.repeat(32_000),
    });
    expect(rl2.status).toBe(429);
    expect(rl2.headers.get('retry-after')).toBeTruthy();
    expect(((await rl2.json()) as { code: string }).code).toBe('RATE_LIMITED');

    // 5. Revoked link fails closed with opaque 404
    const revocable = await createPortalLink({ targetProjectId: projectId, label: 'Portal Revoke Inv' });
    await exec(owner, 'projects.portal.link.revoke', { portalLinkId: revocable.id });
    const revokedRes = await postDecide(app, {
      token: revocable.token,
      body: {
        rfiSubmittalId: otpRfi.id,
        decision: 'approved',
        externalActorName: 'Revoked Caller',
        expectedUpdatedAt: otpRfi.updatedAt,
      },
    });
    expect(revokedRes.status).toBe(404);

    // 6. Expired link fails closed with opaque 404
    const expirable = await createPortalLink({ targetProjectId: projectId, label: 'Portal Expire Inv' });
    await admin((c) =>
      c.query(
        `UPDATE ludy_projects.portal_link SET expires_at = pg_catalog.now() - interval '1 hour' WHERE org_id = $1 AND id = $2`,
        [orgId, expirable.id],
      ),
    );
    const expiredRes = await postDecide(app, {
      token: expirable.token,
      body: {
        rfiSubmittalId: otpRfi.id,
        decision: 'approved',
        externalActorName: 'Expired Caller',
        expectedUpdatedAt: otpRfi.updatedAt,
      },
    });
    expect(expiredRes.status).toBe(404);
  });
});
