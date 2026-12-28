// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for the split API/worker Closing Dossier PDF relay (#13539):
// verifies finance.closing_dossier.{request, source_system, complete, status} end-to-end with
// runClosingDossierPdfJob, covering locked-month enforcement, owner-only and requester-only checks,
// cross-org RLS isolation, single-use jobId conflict, orphan complete refusal, and write-once completion.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import { BlobNotFoundError, Runtime, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries, type ClosingDossierJobStatus } from '@ludy/mod-finance';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { runClosingDossierPdfJob } from '../src/finance-closing-dossier-worker.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { inProcessExtract } from './extract-service.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-closing-dossier-0123456789';
const ISSUER = 'ludy-auth';
const SYSTEM = { type: 'system' as const, component: 'finance.closing_dossier' };

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, new Uint8Array(bytes));
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new BlobNotFoundError(key);
    return b;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

interface Account {
  subject: string;
  email: string;
  session: string;
  userId: string;
}

const suite = ADMIN ? describe : describe.skip;

suite('closing dossier PDF split API/worker relay (#13539)', () => {
  const dbName = `ludy_test_closing_dossier_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let runtime: Runtime;
  let workerRuntime: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();

  const ownerA: Account = { subject: randomUUID(), email: 'owner-a@dossier.test', session: randomUUID(), userId: '' };
  const coOwnerA: Account = { subject: randomUUID(), email: 'coowner-a@dossier.test', session: randomUUID(), userId: '' };
  const adminA: Account = { subject: randomUUID(), email: 'admin-a@dossier.test', session: randomUUID(), userId: '' };
  const ownerB: Account = { subject: randomUUID(), email: 'owner-b@dossier.test', session: randomUUID(), userId: '' };
  let orgA = { slug: '', orgId: '' };
  let orgB = { slug: '', orgId: '' };

  const asUser = (who: Account) => ({ type: 'user' as const, userId: who.userId, aal: 'aal1' as const, sessionId: who.session });

  async function tokenFor(who: Account, options: { mfa?: boolean } = {}) {
    const now = Math.floor(Date.now() / 1000);
    const mfa = options.mfa ? { aal: 'aal2', amr: [{ method: 'totp', timestamp: now }] } : {};
    return new SignJWT({ role: 'authenticated', email: who.email, session_id: who.session, aal: 'aal1', is_anonymous: false, ...mfa })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  }

  async function rpc(path: string, token: string, input: unknown, slug: string | null = orgA.slug) {
    const response = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...(slug ? { 'x-ludy-org': slug } : {}),
      },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const body = (await response.json().catch(() => null)) as ({ json?: unknown } & Record<string, unknown>) | null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: response.status, body: (body && 'json' in body ? body.json : body) as any };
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

    const login = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = username;
      url.password = password;
      return url.toString();
    };
    const appUrl = login('ludy_app', 'test-app-pw');
    pool = createPool({ connectionString: appUrl, max: 6 });
    const db: Db = createDb(pool);
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 2 });

    const register = (target: Db, sessions = false) =>
      new Runtime(target, {
        manifests: TEST_MANIFESTS,
        ...(sessions ? { sessions: createSessionStatusSource('off'), stepUp: 'required' } : {}),
      }).register({
        commands: [...kernelCommands, ...financeCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
      });

    runtime = register(db, true);
    workerRuntime = register(createDb(workerPool));

    const config = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });
    app = createHttpApp({ config, runtime, store, authenticate: createAuthenticator(config, db), pool, aiEnabled: false });

    for (const who of [ownerA, coOwnerA, adminA, ownerB]) {
      const me = await rpc('me/get', await tokenFor(who), undefined, null);
      expect(me.status).toBe(200);
      who.userId = String(me.body?.userId);
    }

    const createdA = await rpc('org/create', await tokenFor(ownerA), { name: 'Org A Dossier', idempotencyKey: randomUUID() }, null);
    orgA = { slug: String(createdA.body?.slug), orgId: String(createdA.body?.orgId) };

    const createdB = await rpc('org/create', await tokenFor(ownerB), { name: 'Org B Dossier', idempotencyKey: randomUUID() }, null);
    orgB = { slug: String(createdB.body?.slug), orgId: String(createdB.body?.orgId) };

    const invCoOwner = await rpc('org/invite', await tokenFor(ownerA, { mfa: true }), { email: coOwnerA.email, role: 'admin' });
    expect((await rpc('invites/accept', await tokenFor(coOwnerA), { token: String(invCoOwner.body?.acceptPath).split('#')[1] }, null)).status).toBe(200);
    expect(
      (
        await rpc(
          'org/changeMemberRole',
          await tokenFor(ownerA, { mfa: true }),
          { userId: coOwnerA.userId, role: 'owner', idempotencyKey: randomUUID() },
        )
      ).status,
    ).toBe(200);

    const invAdmin = await rpc('org/invite', await tokenFor(ownerA, { mfa: true }), { email: adminA.email, role: 'admin' });
    expect((await rpc('invites/accept', await tokenFor(adminA), { token: String(invAdmin.body?.acceptPath).split('#')[1] }, null)).status).toBe(200);

    for (const month of ['2026-01', '2026-02', '2026-03']) {
      expect((await rpc('periodLock/lock', await tokenFor(ownerA), { month, idempotencyKey: randomUUID() })).status).toBe(200);
    }
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('runs request -> worker -> status end-to-end with write-once completion and enforces guards', async () => {
    // Unlocked month refused.
    await expect(
      runtime.execute(
        'finance.closing_dossier.request',
        { jobId: randomUUID(), period: '2026-04' },
        { actor: asUser(ownerA), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'ARCHIVE_PERIOD_OPEN', status: 422 });

    // Non-owner refused.
    await expect(
      runtime.execute(
        'finance.closing_dossier.request',
        { jobId: randomUUID(), period: '2026-03' },
        { actor: asUser(adminA), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Orphan completion refused.
    await expect(
      workerRuntime.execute(
        'finance.closing_dossier.complete',
        {
          jobId: randomUUID(),
          ok: false,
          storageKey: null,
          generation: null,
          sha256: null,
          pageCount: null,
          bytes: null,
          payloadSha256: null,
          errorCode: 'CLOSING_DOSSIER_PDF_FAILED',
        },
        { actor: SYSTEM, orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'CLOSING_DOSSIER_PDF_FAILED', status: 404 });

    // Valid request from ownerA.
    const jobId = randomUUID();
    const req = await runtime.execute<{ jobId: string; period: string; legalEntityId: string }>(
      'finance.closing_dossier.request',
      { jobId, period: '2026-03' },
      { actor: asUser(ownerA), orgId: orgA.orgId },
    );
    expect(req.jobId).toBe(jobId.toLowerCase());

    // Duplicate jobId rejected (single-use, case-insensitive).
    await expect(
      runtime.execute(
        'finance.closing_dossier.request',
        { jobId: jobId.toUpperCase(), period: '2026-03' },
        { actor: asUser(ownerA), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT', status: 409 });

    // Status is initially pending for requester.
    const pending = await runtime.query<ClosingDossierJobStatus>(
      'finance.closing_dossier.status',
      { jobId },
      { actor: asUser(ownerA), orgId: orgA.orgId },
    );
    expect(pending.status).toBe('pending');

    // Another owner in same org cannot read requester's job status.
    await expect(
      runtime.query('finance.closing_dossier.status', { jobId }, { actor: asUser(coOwnerA), orgId: orgA.orgId }),
    ).rejects.toMatchObject({ status: 403 });

    // Other org cannot read job status (RLS isolation).
    await expect(
      runtime.query('finance.closing_dossier.status', { jobId }, { actor: asUser(ownerB), orgId: orgB.orgId }),
    ).rejects.toMatchObject({ status: 404 });

    // Worker renders PDF via in-process extract sandbox and reads source_system under worker RLS.
    await runClosingDossierPdfJob(
      { runtime: workerRuntime, store, extract: inProcessExtract() },
      { orgId: orgA.orgId, targetKind: 'closing_dossier_pdf', jobId: req.jobId, period: req.period, legalEntityId: req.legalEntityId },
      0,
    );

    const ready = await runtime.query<ClosingDossierJobStatus>(
      'finance.closing_dossier.status',
      { jobId },
      { actor: asUser(ownerA), orgId: orgA.orgId },
    );
    expect(ready.status).toBe('ready');
    if (ready.status === 'ready') {
      expect(ready.bytes).toBeGreaterThan(0);
      expect(ready.pageCount).toBeGreaterThanOrEqual(1);
    }

    // Write-once completion: a late failure must not overwrite ready status.
    await workerRuntime.execute(
      'finance.closing_dossier.complete',
      {
        jobId: req.jobId,
        ok: false,
        storageKey: null,
        generation: null,
        sha256: null,
        pageCount: null,
        bytes: null,
        payloadSha256: null,
        errorCode: 'CLOSING_DOSSIER_PDF_FAILED',
      },
      { actor: SYSTEM, orgId: orgA.orgId },
    );
    const stillReady = await runtime.query<ClosingDossierJobStatus>(
      'finance.closing_dossier.status',
      { jobId },
      { actor: asUser(ownerA), orgId: orgA.orgId },
    );
    expect(stillReady.status).toBe('ready');
  });
});
