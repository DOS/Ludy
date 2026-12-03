// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (Decision 7, #6305): zero-oracle /api/projects/portal/otp/verify, pre-allowlist verify
// rate limiting, split-origin x-ludy-portal-session + CORS preflight, concurrent portal_otp_request burst
// serialization, and strict ludy_app-only definer execute matrix on PostgreSQL 17.
// Part of the invariant suite: keep self-contained (import only workspace packages/app code under test and ./fixtures/*).
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, DEFAULT_MESSAGE_ID_DOMAIN, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  PORTAL_SESSION_HEADER,
  type ProjectPortalLinkCreateResult,
} from '@ludy/kernel-contract';
import { contentGeneration, Runtime, sha256Hex, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import type { MailProvider, OutboundMail } from '@ludy/mail';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { createAuthenticator } from '../../src/auth.ts';
import { loadConfig } from '../../src/config.ts';
import { createHttpApp } from '../../src/http.ts';
import { runMailJob } from '../../src/mail-queue.ts';
import { MAIL_TEMPLATES } from '../../src/mail-templates.ts';
import { RateLimiter } from '../../src/rate-limit.ts';
import {
  auditRoleFunctionExecute,
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return contentGeneration(sha256Hex(bytes));
  }
  async get(key: string) {
    const bytes = this.blobs.get(key);
    if (!bytes) throw new Error(`missing ${key}`);
    return bytes;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

suite('invariant (#6305): portal OTP anti-enumeration, split-origin session header, and burst lock ordering', () => {
  const dbName = `ludy_inv_portal_otp_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let ids: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let db: ReturnType<typeof createDb>;
  let workerDb: ReturnType<typeof createDb>;
  let runtime: Runtime;
  let workerRuntime: Runtime;
  let webDistDir = '';
  const store = new MemoryStore();

  let orgId = '';
  let ownerId = '';
  let projectId = '';
  let portalTaskId = '';

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

  async function adminQuery<R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<pg.QueryResult<R>> {
    const c = createDbClient({ connectionString: adminUrl }, ids);
    await c.connect();
    try {
      return (values !== undefined ? await c.query(text, values) : await c.query(text)) as pg.QueryResult<R>;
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
    ids = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, ids);

    const loginUrl = (role: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = ids ? ids.roleName(role) : role;
      u.password = password;
      return u.toString();
    };

    appPool = createDbPool({ connectionString: loginUrl('ludy_app', 'test-app-pw'), max: 12 }, ids);
    workerPool = createDbPool({ connectionString: loginUrl('ludy_worker', 'test-worker-pw'), max: 4 }, ids);
    db = createDb(appPool);
    workerDb = createDb(workerPool);

    const registry = {
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    };
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS, entitlements: async () => ['projects'] }).register(registry);
    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS, entitlements: async () => ['projects'] }).register(registry);

    ownerId = await upsertIdentity(db, {
      issuer: 'portal-otp-inv',
      subject: 'owner',
      email: 'owner@portal-inv.test',
      name: 'Portal Inv Owner',
    });
    orgId = (await createOrg(runtime, asUser(ownerId), 'Portal OTP Inv Org')).orgId;

    const proj = await runtime.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Portal Invariant Project', visibility: 'org' },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    projectId = proj.projectId;

    const task = await runtime.execute<{ taskId: string }>(
      'projects.task.create',
      { projectId, title: 'Deliverable One' },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );

    const linkForSetup = await runtime.execute<ProjectPortalLinkCreateResult>(
      'projects.portal.link.create',
      {
        projectId,
        label: 'Setup Portal',
        allowedEmails: ['allowed@client.test'],
        allowClientFeedback: true,
      },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    const added = await runtime.execute<{ portalTask: { id: string } }>(
      'projects.portal.task.add',
      { portalLinkId: linkForSetup.link.id, taskId: task.taskId, clientTitle: 'Deliverable One' },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    portalTaskId = added.portalTask.id;

    webDistDir = mkdtempSync(join(tmpdir(), 'ludy-inv-portal-otp-'));
    writeFileSync(join(webDistDir, 'index.html'), '<!doctype html><title>Ludy</title>');
  }, 60_000);

  afterAll(async () => {
    await Promise.all([appPool?.end(), workerPool?.end()]);
    if (webDistDir) rmSync(webDistDir, { recursive: true, force: true });
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await root.end();
    }
  });

  function makeEdgeApp(opts?: { emailOtpVerifyPerMin?: number }) {
    const config = loadConfig({
      DATABASE_URL: adminUrl,
      AUTH_JWT_SECRET: 'inv-portal-otp-secret-0123456789abcdef',
      AUTH_ISSUER: 'ludy-auth',
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: webDistDir,
      PUBLIC_URL: 'http://localhost:8080/',
      CORS_ALLOWED_ORIGINS: 'https://app.ludy.vn',
    });
    return createHttpApp({
      config,
      runtime,
      store,
      authenticate: createAuthenticator(config, db),
      pool: appPool,
      aiEnabled: false,
      portalLimits: {
        views: new RateLimiter({ perMinute: 100 }),
        otpRequest: new RateLimiter({ perMinute: 100 }),
        emailOtpRequest: new RateLimiter({ perMinute: 100 }),
        otpVerify: new RateLimiter({ perMinute: 100 }),
        emailOtpVerify: new RateLimiter({ perMinute: opts?.emailOtpVerifyPerMin ?? 100 }),
        feedback: new RateLimiter({ perMinute: 100 }),
      },
    });
  }

  it('pins definer search_path and exclusive ludy_app EXECUTE grants on portal_otp_request and portal_otp_verify', async () => {
    for (const fn of [
      'ludy_projects.portal_otp_request(text,text,text,text,text)',
      'ludy_projects.portal_otp_verify(text,text,text,text)',
    ]) {
      const { rows } = await adminQuery<{ prosecdef: boolean; proconfig: string[] | null }>(
        `SELECT p.prosecdef, p.proconfig
         FROM pg_catalog.pg_proc p
         WHERE p.oid = $1::regprocedure`,
        [fn],
      );
      expect(rows[0]?.prosecdef, `${fn} SECURITY DEFINER`).toBe(true);
      expect(rows[0]?.proconfig, `${fn} pinned search_path`).toContain('search_path=pg_catalog, pg_temp');

      const client = createDbClient({ connectionString: adminUrl }, ids);
      await client.connect();
      try {
        const res = await auditRoleFunctionExecute(client, ids, fn, ['ludy_app']);
        for (const r of res.rows) {
          expect(r.ok, `${r.rolname} EXECUTE on ${fn}`).toBe(r.expected);
        }
        const pub = await client.query<{ ok: boolean }>(
          `SELECT pg_catalog.has_function_privilege('public', $1::regprocedure, 'EXECUTE') AS ok`,
          [fn],
        );
        expect(pub.rows[0]?.ok, `PUBLIC EXECUTE on ${fn}`).toBe(false);
      } finally {
        await client.end();
      }
    }
  });

  it('returns byte-identical 401 {verified:false,reason:invalid} across all failure states and uniform pre-allowlist 429', async () => {
    const edgeApp = makeEdgeApp();
    const allowedEmail = 'allowed@client.test';
    const link = await runtime.execute<ProjectPortalLinkCreateResult>(
      'projects.portal.link.create',
      {
        projectId,
        label: 'Oracle Check Portal',
        allowedEmails: [allowedEmail],
        allowClientFeedback: true,
      },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );

    const sentMails: OutboundMail[] = [];
    const mailer: MailProvider = {
      name: 'inv_portal_smtp',
      enabled: true,
      sendRetrySafety: 'idempotent',
      async send(mail) {
        sentMails.push(mail);
        return { status: 'accepted', providerMessageId: randomUUID() };
      },
      parseWebhook: () => [],
    };
    const drainMails = async () => {
      const queued = await adminQuery<{ id: string }>(
        `SELECT id FROM ludy_kernel.mail_message WHERE org_id = $1 AND status = 'queued' ORDER BY created_at ASC`,
        [orgId],
      );
      for (const row of queued.rows) {
        await runMailJob(
          {
            workerDb,
            runtime: workerRuntime,
            mailer,
            templates: MAIL_TEMPLATES,
            store,
            publicUrl: 'https://portal.example.test',
            bounceDomain: DEFAULT_MESSAGE_ID_DOMAIN,
          },
          { orgId, messageId: row.id },
        );
      }
    };

    const verifyPost = (email: string, code: string) =>
      edgeApp.request('/api/projects/portal/otp/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: link.token, email, code }),
      });

    // 1) Unlisted email.
    const unlistedRes = await verifyPost('unlisted@evil.test', '123456');
    const baselineBody = await unlistedRes.text();
    expect(unlistedRes.status).toBe(401);
    expect(unlistedRes.headers.get('set-cookie')).toBeNull();
    expect(JSON.parse(baselineBody)).toEqual({ verified: false, reason: 'invalid' });

    // 2) Pending (not_ready) OTP before worker mints otp_sha256.
    await edgeApp.request('/api/projects/portal/otp/request', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: link.token, email: allowedEmail }),
    });
    const pendingRes = await verifyPost(allowedEmail, '123456');
    expect(pendingRes.status).toBe(401);
    expect(pendingRes.headers.get('set-cookie')).toBeNull();
    expect(await pendingRes.text()).toBe(baselineBody);

    // 3) Expired OTP.
    await drainMails();
    expect(sentMails).toHaveLength(1);
    const code1 = /\b(\d{6})\b/.exec(sentMails[0]!.text)![1]!;
    await adminQuery(
      `UPDATE ludy_projects.portal_otp SET expires_at = now() - interval '1 minute'
       WHERE org_id = $1 AND portal_link_id = $2`,
      [orgId, link.link.id],
    );
    const expiredRes = await verifyPost(allowedEmail, code1);
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.headers.get('set-cookie')).toBeNull();
    expect(await expiredRes.text()).toBe(baselineBody);

    // 4) Wrong code x5 -> DB still tracks attempts and locks out at 5 while response stays byte-identical 401.
    await edgeApp.request('/api/projects/portal/otp/request', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: link.token, email: allowedEmail }),
    });
    await drainMails();
    expect(sentMails).toHaveLength(2);
    const code2 = /\b(\d{6})\b/.exec(sentMails[1]!.text)![1]!;
    const wrongCode = code2 === '000000' ? '111111' : '000000';

    for (let i = 0; i < 5; i += 1) {
      const badRes = await verifyPost(allowedEmail, wrongCode);
      expect(badRes.status).toBe(401);
      expect(badRes.headers.get('set-cookie')).toBeNull();
      expect(await badRes.text()).toBe(baselineBody);
    }

    const dbLockState = await adminQuery<{ attempts: number; invalidated_at: Date | null }>(
      `SELECT attempts, invalidated_at FROM ludy_projects.portal_otp
       WHERE org_id = $1 AND portal_link_id = $2
       ORDER BY created_at DESC LIMIT 1`,
      [orgId, link.link.id],
    );
    expect(dbLockState.rows[0]?.attempts).toBe(5);
    expect(dbLockState.rows[0]?.invalidated_at).not.toBeNull();

    // Even the real code fails with byte-identical 401 once locked.
    const postLockRes = await verifyPost(allowedEmail, code2);
    expect(postLockRes.status).toBe(401);
    expect(postLockRes.headers.get('set-cookie')).toBeNull();
    expect(await postLockRes.text()).toBe(baselineBody);

    // 5) Pre-allowlist per-(tokenHash, emailHash) verify rate limiter returns uniform 429 for listed & unlisted.
    const rateLimitedApp = makeEdgeApp({ emailOtpVerifyPerMin: 2 });
    for (const probeEmail of ['unlisted@evil.test', allowedEmail]) {
      for (const expectedStatus of [401, 401, 429]) {
        const res = await rateLimitedApp.request('/api/projects/portal/otp/verify', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: link.token, email: probeEmail, code: '123456' }),
        });
        expect(res.status, `${probeEmail} -> ${expectedStatus}`).toBe(expectedStatus);
        if (expectedStatus === 429) {
          expect(res.headers.get('retry-after')).toBeTruthy();
        }
      }
    }
  });

  it('authenticates split-origin /view and /feedback via x-ludy-portal-session without Cookie and permits header in CORS preflight', async () => {
    const edgeApp = makeEdgeApp();
    const allowedEmail = 'split@client.test';
    const linkA = await runtime.execute<ProjectPortalLinkCreateResult>(
      'projects.portal.link.create',
      {
        projectId,
        label: 'Split Origin Portal A',
        allowedEmails: [allowedEmail],
        allowClientFeedback: true,
      },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    const linkB = await runtime.execute<ProjectPortalLinkCreateResult>(
      'projects.portal.link.create',
      {
        projectId,
        label: 'Split Origin Portal B',
        allowedEmails: [allowedEmail],
        allowClientFeedback: true,
      },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );

    const taskRes = await runtime.execute<{ taskId: string }>(
      'projects.task.create',
      { projectId, title: 'Split Origin Task' },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    const addedTaskA = await runtime.execute<{ portalTask: { id: string } }>(
      'projects.portal.task.add',
      { portalLinkId: linkA.link.id, taskId: taskRes.taskId, clientTitle: 'Split Origin Deliverable' },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    expect(portalTaskId).toBeTruthy();

    // CORS preflight permits x-ludy-portal-session from app.ludy.vn without Allow-Credentials.
    for (const path of ['/api/projects/portal/view', '/api/projects/portal/feedback']) {
      const preflight = await edgeApp.request(path, {
        method: 'OPTIONS',
        headers: {
          origin: 'https://app.ludy.vn',
          'access-control-request-method': 'POST',
          'access-control-request-headers': `content-type, ${PORTAL_SESSION_HEADER}`,
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('access-control-allow-origin')).toBe('https://app.ludy.vn');
      expect(preflight.headers.get('access-control-allow-headers')).toContain(PORTAL_SESSION_HEADER);
      expect(preflight.headers.get('access-control-allow-credentials')).toBeNull();
    }

    const sentMails: OutboundMail[] = [];
    const mailer: MailProvider = {
      name: 'inv_split_smtp',
      enabled: true,
      sendRetrySafety: 'idempotent',
      async send(mail) {
        sentMails.push(mail);
        return { status: 'accepted', providerMessageId: randomUUID() };
      },
      parseWebhook: () => [],
    };
    await edgeApp.request('/api/projects/portal/otp/request', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: linkA.token, email: allowedEmail }),
    });
    const queued = await adminQuery<{ id: string }>(
      `SELECT id FROM ludy_kernel.mail_message WHERE org_id = $1 AND status = 'queued' ORDER BY created_at DESC LIMIT 1`,
      [orgId],
    );
    await runMailJob(
      {
        workerDb,
        runtime: workerRuntime,
        mailer,
        templates: MAIL_TEMPLATES,
        store,
        publicUrl: 'https://portal.example.test',
        bounceDomain: DEFAULT_MESSAGE_ID_DOMAIN,
      },
      { orgId, messageId: queued.rows[0]!.id },
    );
    const code = /\b(\d{6})\b/.exec(sentMails[0]!.text)![1]!;

    const verifyRes = await edgeApp.request('/api/projects/portal/otp/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://app.ludy.vn' },
      body: JSON.stringify({ token: linkA.token, email: allowedEmail, code }),
    });
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.headers.get('access-control-allow-origin')).toBe('https://app.ludy.vn');
    const verifyJson = (await verifyRes.json()) as { verified: boolean; sessionToken?: string };
    expect(verifyJson.verified).toBe(true);
    const sessionToken = verifyJson.sessionToken!;
    expect(sessionToken.startsWith('pp1.')).toBe(true);

    // Header-only (zero Cookie) unlocks /view and /feedback for linkA.
    const viewA = await edgeApp.request('/api/projects/portal/view', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://app.ludy.vn',
        [PORTAL_SESSION_HEADER]: sessionToken,
      },
      body: JSON.stringify({ token: linkA.token }),
    });
    expect(viewA.status).toBe(200);
    expect(await viewA.json()).toMatchObject({ requiresEmailOtp: false, portalLabel: 'Split Origin Portal A' });

    const fbA = await edgeApp.request('/api/projects/portal/feedback', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://app.ludy.vn',
        [PORTAL_SESSION_HEADER]: sessionToken,
      },
      body: JSON.stringify({
        token: linkA.token,
        portalTaskId: addedTaskA.portalTask.id,
        verdict: 'approved',
        authorName: 'Split Client',
      }),
    });
    expect(fbA.status).toBe(201);

    // LinkA's sessionToken MUST NOT unlock linkB.
    const viewB = await edgeApp.request('/api/projects/portal/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [PORTAL_SESSION_HEADER]: sessionToken },
      body: JSON.stringify({ token: linkB.token }),
    });
    expect(viewB.status).toBe(200);
    expect(await viewB.json()).toMatchObject({ requiresEmailOtp: true });

    const fbB = await edgeApp.request('/api/projects/portal/feedback', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [PORTAL_SESSION_HEADER]: sessionToken },
      body: JSON.stringify({ token: linkB.token, verdict: 'approved', authorName: 'Cross Link' }),
    });
    expect(fbB.status).toBe(401);
    expect(await fbB.json()).toMatchObject({ code: 'PORTAL_OTP_REQUIRED' });

    // Removing email from allowlist immediately revokes the sessionToken.
    await runtime.execute(
      'projects.portal.link.update',
      { portalLinkId: linkA.link.id, allowedEmails: ['other@client.test'] },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    const revokedView = await edgeApp.request('/api/projects/portal/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [PORTAL_SESSION_HEADER]: sessionToken },
      body: JSON.stringify({ token: linkA.token }),
    });
    expect(revokedView.status).toBe(200);
    expect(await revokedView.json()).toMatchObject({ requiresEmailOtp: true });
  });

  it('serializes concurrent portal_otp_request bursts at <= 5/hr and prevents unlisted emails from consuming allowlisted budget', async () => {
    const allowedEmail = 'burst@client.test';
    const link = await runtime.execute<ProjectPortalLinkCreateResult>(
      'projects.portal.link.create',
      {
        projectId,
        label: 'Burst Lock Portal',
        allowedEmails: [allowedEmail],
      },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );

    const tokenHash = sha256Hex(link.token);
    const allowedHash = sha256Hex(allowedEmail);
    const unlistedEmail = 'noise@evil.test';
    const unlistedHash = sha256Hex(unlistedEmail);

    // Unlisted email burst must create 0 rows and leave allowlisted budget untouched.
    await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        appPool.query(
          `SELECT ludy_projects.portal_otp_request($1, $2, $3, $4, $5) AS result`,
          [tokenHash, unlistedEmail, unlistedHash, sha256Hex(`10.0.0.${idx}`), DEFAULT_MESSAGE_ID_DOMAIN],
        ),
      ),
    );
    const afterUnlisted = await adminQuery<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM ludy_projects.portal_otp WHERE org_id = $1 AND portal_link_id = $2`,
      [orgId, link.link.id],
    );
    expect(afterUnlisted.rows[0]?.cnt).toBe(0);

    // Concurrent burst of 8 requests for the allowlisted email must serialize on portal_link FOR UPDATE
    // and issue at most 5 portal_otp rows.
    const burstResults = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        appPool.query<{ result: { issued: boolean; status?: string } }>(
          `SELECT ludy_projects.portal_otp_request($1, $2, $3, $4, $5) AS result`,
          [tokenHash, allowedEmail, allowedHash, sha256Hex(`10.1.0.${idx}`), DEFAULT_MESSAGE_ID_DOMAIN],
        ),
      ),
    );
    const issuedCount = burstResults.filter((r) => r.rows[0]?.result?.issued === true).length;
    const rateLimitedCount = burstResults.filter((r) => r.rows[0]?.result?.status === 'rate_limited').length;
    expect(issuedCount).toBe(5);
    expect(rateLimitedCount).toBe(3);

    const dbOtpRows = await adminQuery<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM ludy_projects.portal_otp WHERE org_id = $1 AND portal_link_id = $2`,
      [orgId, link.link.id],
    );
    expect(dbOtpRows.rows[0]?.cnt).toBe(5);
  });
});
