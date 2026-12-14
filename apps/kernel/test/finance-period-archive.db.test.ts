// SPDX-License-Identifier: AGPL-3.0-only
// Period SHA-256 WORM archive manifest (ludy-period-archive-v1) & year-archive tax receipts / owner briefs
// integration tests (#8733, BRIEF-2; Refs #8572), on a real PostgreSQL 17, through RPC and HTTP routes.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import type { ExtractClient } from '@ludy/extract-contract';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import { BlobNotFoundError, Runtime, fileKey, periodArchiveKey, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { extractAndPropose, financeCommands, financeQueries } from '@ludy/mod-finance';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { type PeriodArchiveManifest } from '../src/period-archive.ts';
import { runYearArchive, type YearArchiveManifest } from '../src/year-archive.ts';
import { inProcessExtract } from './extract-service.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const FIXTURE = readFileSync(new URL('../../extract/test/fixtures/einvoice-basic.xml', import.meta.url), 'utf8');
const SECRET = 'test-only-jwt-secret-for-period-archive-0123456789';
const ISSUER = 'ludy-auth';
const BUYER_TAX_CODE = '0309876546';

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    if (!this.blobs.has(key)) this.blobs.set(key, bytes);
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

suite('period SHA-256 WORM archive & year-archive receipts/briefs (#8733)', () => {
  const dbName = `ludy_test_period_archive_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let runtime: Runtime;
  let workerRuntime: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();
  let extract: ExtractClient;
  const owner: Account = { subject: randomUUID(), email: 'owner@period-archive.test', session: randomUUID(), userId: '' };
  const adminUser: Account = { subject: randomUUID(), email: 'admin@period-archive.test', session: randomUUID(), userId: '' };
  const outsider: Account = { subject: randomUUID(), email: 'outsider@period-archive.test', session: randomUUID(), userId: '' };
  let org = { slug: '', orgId: '' };
  let otherOrg = { slug: '', orgId: '' };
  let invoiceNo = 8100;
  let receiptKey202503 = '';
  let purchaseKey202503 = '';

  const asUser = (who: Account) => ({ type: 'user' as const, userId: who.userId, aal: 'aal1' as const, sessionId: who.session });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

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

  async function rpc(path: string, token: string, input: unknown, slug: string | null = org.slug) {
    const response = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(slug ? { 'x-ludy-org': slug } : {}) },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const body = (await response.json().catch(() => null)) as ({ json?: unknown } & Record<string, unknown>) | null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: response.status, body: (body && 'json' in body ? body.json : body) as any };
  }

  async function get(path: string, who: Account = owner, slug = org.slug) {
    return app.request(path, { headers: { authorization: `Bearer ${await tokenFor(who)}`, 'x-ludy-org': slug } });
  }

  async function recordPurchase(date: string) {
    const bytes = new TextEncoder().encode(
      FIXTURE.replace('<SHDon>1234</SHDon>', `<SHDon>${invoiceNo++}</SHDon>`).replace('<NLap>2026-09-15</NLap>', `<NLap>${date}</NLap>`),
    );
    const sha256 = sha256Hex(bytes);
    const storageKey = fileKey(org.orgId, sha256);
    const generation = await store.put(storageKey, bytes);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      { filename: `hd-${date}.xml`, contentType: 'application/xml', sizeBytes: bytes.byteLength, sha256, storageKey, generation, source: 'upload' },
      { actor: asUser(owner), orgId: org.orgId },
    );
    const { proposalId } = await extractAndPropose({ runtime: workerRuntime, store, extractor: null, extract, today: () => '2026-10-21' }, org.orgId, fileId);
    const approved = await rpc('inbox/approve', await tokenFor(adminUser, { mfa: true }), {
      acceptUnverifiedSignature: true,
      id: proposalId,
      revision: 1,
      idempotencyKey: randomUUID(),
    });
    expect(approved.status).toBe(200);
    return storageKey;
  }

  async function recordReceipt(period: string, filename: string, content: string) {
    const bytes = new TextEncoder().encode(`%PDF-1.4\n${content}\n`);
    const sha256 = sha256Hex(bytes);
    const storageKey = fileKey(org.orgId, sha256);
    const generation = await store.put(storageKey, bytes);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      { filename, contentType: 'application/pdf', sizeBytes: bytes.byteLength, sha256, storageKey, generation, source: 'upload' },
      { actor: asUser(owner), orgId: org.orgId },
    );
    const recorded = await rpc('financeMonthEnd/taxFilingReceipts/record', await tokenFor(owner), {
      period,
      returnKind: 'vat_01_gtgt',
      fileId,
      fileSha256: sha256,
      fileName: filename,
      contentType: 'application/pdf',
      receiptNumber: `TB-${period}`,
      submittedOn: '2025-04-15',
    });
    expect(recorded.status).toBe(200);
    return { receiptId: String(recorded.body?.receiptId), fileId, storageKey, sha256 };
  }

  beforeAll(async () => {
    extract = inProcessExtract();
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
      new Runtime(target, { manifests: TEST_MANIFESTS, ...(sessions ? { sessions: createSessionStatusSource('off'), stepUp: 'required' } : {}) }).register({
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

    for (const who of [owner, adminUser, outsider]) {
      const me = await rpc('me/get', await tokenFor(who), undefined, null);
      expect(me.status).toBe(200);
      who.userId = String(me.body?.userId);
    }
    const created = await rpc('org/create', await tokenFor(owner), { name: 'Cong ty WORM Archive', idempotencyKey: randomUUID() }, null);
    org = { slug: String(created.body?.slug), orgId: String(created.body?.orgId) };
    const invite = await rpc('org/invite', await tokenFor(owner, { mfa: true }), { email: adminUser.email, role: 'admin' });
    expect((await rpc('invites/accept', await tokenFor(adminUser), { token: String(invite.body?.acceptPath).split('#')[1] }, null)).status).toBe(200);
    expect((await rpc('org/setTaxCode', await tokenFor(owner), { taxCode: BUYER_TAX_CODE })).status).toBe(200);
    const other = await rpc('org/create', await tokenFor(outsider), { name: 'Cong ty khac', idempotencyKey: randomUUID() }, null);
    otherOrg = { slug: String(other.body?.slug), orgId: String(other.body?.orgId) };

    purchaseKey202503 = await recordPurchase('2025-03-10');
    const rec202503 = await recordReceipt('2025-03', 'tb-gtgt-2025-03.pdf', 'receipt-2025-03');
    receiptKey202503 = rec202503.storageKey;
    // Out-of-year receipt to confirm year-archive range filtering.
    await recordReceipt('2024-12', 'tb-gtgt-2024-12.pdf', 'receipt-2024-12');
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

  it('refuses period archive build on an unlocked month, for non-owners, and for system actors', async () => {
    const unlocked = await rpc('periodArchive/build', await tokenFor(owner), { period: '2025-03', idempotencyKey: randomUUID() });
    expect(unlocked).toMatchObject({ status: 422, body: { code: 'ARCHIVE_PERIOD_OPEN' } });

    // Lock 2025-01 through 2025-03.
    for (const month of ['2025-01', '2025-02', '2025-03']) {
      expect((await rpc('periodLock/lock', await tokenFor(owner), { month, idempotencyKey: randomUUID() })).status).toBe(200);
    }

    // Non-owner (admin) refused.
    expect((await rpc('periodArchive/build', await tokenFor(adminUser), { period: '2025-03', idempotencyKey: randomUUID() })).status).toBe(403);

    // System actor refused on finance.period_archive.build.
    const fakeSha = sha256Hex('fake');
    await expect(
      workerRuntime.execute(
        'finance.period_archive.build',
        {
          period: '2025-03',
          manifestKey: periodArchiveKey(org.orgId, '2025-03', fakeSha),
          manifestSha256: fakeSha,
          manifestGeneration: 'gen-1',
          briefSha256: fakeSha,
          ledgerFingerprint: fakeSha,
          parts: 0,
          taxFilingReceipts: 0,
          documents: 0,
        },
        { actor: { type: 'system', component: 'finance.archive' }, orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
  });

  it('builds deterministic ludy-period-archive-v1 manifest, serves HTTP manifest/verify, and detects tampering', async () => {
    const built = await rpc('periodArchive/build', await tokenFor(owner), { period: '2025-03', idempotencyKey: randomUUID() });
    expect(built.status).toBe(200);
    expect(built.body.manifestKey).toMatch(new RegExp(`^archive/${org.orgId}/period/2025-03/[0-9a-f]{64}$`));
    expect(built.body.taxFilingReceipts).toBe(1);
    expect(built.body.documents).toBe(1);

    // Audit row is metadata-only.
    const auditRows = await admin(async (c) =>
      (await c.query(`SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.period_archive.build' AND outcome = 'ok'`, [org.orgId])).rows,
    );
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]?.detail).toMatchObject({
      format: 'ludy-period-archive-v1',
      period: '2025-03',
      manifest_key: built.body.manifestKey,
      tax_filing_receipts: 1,
      documents: 1,
    });

    // HTTP manifest & verify routes enforce owner-only, org isolation, and no-store caching.
    expect((await get('/api/finance-archive/period/2025-03/manifest', adminUser)).status).toBe(403);
    expect((await get('/api/finance-archive/period/2025-03/manifest', outsider, otherOrg.slug)).status).toBe(404);
    expect((await get('/api/finance-archive/period/2025-04/manifest')).status).toBe(404);

    const manifestRes = await get('/api/finance-archive/period/2025-03/manifest');
    expect(manifestRes.status).toBe(200);
    expect(manifestRes.headers.get('cache-control')).toBe('private, no-store');
    const manifest = (await manifestRes.json()) as PeriodArchiveManifest;
    expect(manifest).toMatchObject({
      format: 'ludy-period-archive-v1',
      orgId: org.orgId,
      period: '2025-03',
      vatPeriod: '2025-03',
    });
    expect(manifest.parts.map((p) => p.kind)).toEqual(['tax_brief', 'vat_working', 'vat_xml']);
    expect(manifest.taxFilingReceipts).toHaveLength(1);
    expect(manifest.taxFilingReceipts[0]).toMatchObject({ period: '2025-03', returnKind: 'vat_01_gtgt', key: receiptKey202503 });
    expect(manifest.documents).toHaveLength(1);
    expect(manifest.documents[0]?.key).toBe(purchaseKey202503);

    const verifyOkRes = await get('/api/finance-archive/period/2025-03/verify');
    expect(verifyOkRes.status).toBe(200);
    expect(verifyOkRes.headers.get('cache-control')).toBe('private, no-store');
    expect(await verifyOkRes.json()).toEqual({
      period: '2025-03',
      legalEntityId: manifest.legalEntityId,
      ok: true,
      checked: 1 + manifest.parts.length + manifest.taxFilingReceipts.length + manifest.documents.length,
      problems: [],
    });

    // Tamper detection: corrupt the tax_brief part and delete the purchase document original.
    const briefPart = manifest.parts.find((p) => p.kind === 'tax_brief')!;
    const savedBrief = store.blobs.get(briefPart.key)!;
    const savedPurchase = store.blobs.get(purchaseKey202503)!;
    store.blobs.set(briefPart.key, new TextEncoder().encode('tampered-brief'));
    store.blobs.delete(purchaseKey202503);

    const verifyTampered = await (await get('/api/finance-archive/period/2025-03/verify')).json();
    expect(verifyTampered.ok).toBe(false);
    expect(verifyTampered.problems).toEqual(
      expect.arrayContaining([
        { code: 'changed', name: briefPart.name },
        { code: 'missing', name: manifest.documents[0]?.filename },
      ]),
    );

    // Restore blobs for the year-archive test below.
    store.blobs.set(briefPart.key, savedBrief);
    store.blobs.set(purchaseKey202503, savedPurchase);
  });

  it('includes taxFilingReceipts and owner-tax-briefs-<year>.json in year-archive and verifies receipt integrity', async () => {
    for (let m = 4; m <= 12; m++) {
      expect((await rpc('periodLock/lock', await tokenFor(owner), { month: `2025-${String(m).padStart(2, '0')}`, idempotencyKey: randomUUID() })).status).toBe(200);
    }
    const asked = await rpc('yearArchive/build', await tokenFor(owner, { mfa: true }), { year: 2025, idempotencyKey: randomUUID() });
    expect(asked.status).toBe(200);
    const events = await admin(async (c) =>
      (await c.query(`SELECT payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'finance.archive_requested'`, [org.orgId])).rows,
    );
    const requestCommandId = String(events[0]?.payload.requestCommandId);

    const built = await runYearArchive({ runtime: workerRuntime, store }, org.orgId, 2025, { requestCommandId });
    expect(built.recorded).toBe(true);

    const manifestRes = await get('/api/finance-archive/2025/manifest');
    expect(manifestRes.status).toBe(200);
    const manifest = (await manifestRes.json()) as YearArchiveManifest;
    expect(manifest.format).toBe('crove-year-archive-v1');

    // Includes owner-tax-briefs-2025.json as a tax_brief part.
    const taxBriefPart = manifest.parts.find((p) => p.kind === 'tax_brief');
    expect(taxBriefPart?.name).toBe('owner-tax-briefs-2025.json');
    const partRes = await get(`/api/finance-archive/2025/${taxBriefPart?.sha256}`);
    expect(partRes.status).toBe(200);
    expect(partRes.headers.get('content-type')).toContain('application/json');
    const briefsDoc = await partRes.json();
    expect(briefsDoc).toMatchObject({ format: 'ludy-owner-tax-briefs-v1', orgId: org.orgId, year: 2025 });
    expect(briefsDoc.briefs).toHaveLength(12);

    // Includes only 2025 receipt (excludes 2024-12 receipt).
    expect(manifest.taxFilingReceipts).toHaveLength(1);
    expect(manifest.taxFilingReceipts?.[0]).toMatchObject({
      period: '2025-03',
      returnKind: 'vat_01_gtgt',
      filename: 'tb-gtgt-2025-03.pdf',
      key: receiptKey202503,
    });

    // Verification passes when intact, fails when receipt bytes are tampered.
    expect(await (await get('/api/finance-archive/2025/verify')).json()).toEqual({
      year: 2025,
      ok: true,
      checked: 1 + manifest.parts.length + manifest.documents.length + 1,
      problems: [],
    });

    store.blobs.set(receiptKey202503, new TextEncoder().encode('%PDF-1.4\ntampered\n'));
    const tampered = await (await get('/api/finance-archive/2025/verify')).json();
    expect(tampered.ok).toBe(false);
    expect(tampered.problems).toContainEqual({ code: 'changed', name: 'tb-gtgt-2025-03.pdf' });
  });
});
