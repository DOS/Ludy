// SPDX-License-Identifier: AGPL-3.0-only
// Stage 7F (#5383): opt-in public careers portal (/api/hr/careers/:orgSlug & /:openingId/apply, zero CAPTCHA,
// Vietnam PDPL 91/2025/QH15 consent, magic-byte PDF/DOCX CV upload), employee referrals, standardized 3-to-5-criterion
// interview scorecards, Ly JD drafting + pseudonymized C1 scorecard synthesis, and Offer Letter PDF with human approval gate.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PayrollPromptLeakError } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  HR_ERASED_NAME,
  type HrCandidateCvResult,
  type HrCandidateEraseResult,
  type HrCandidateView,
  type HrJdDraftResult,
  type HrJobOfferPdfResult,
  type HrJobOfferView,
  type HrJobOfferWritten,
  type HrOpeningView,
  type HrOpeningWritten,
  type HrPublicCareersApplyResult,
  type HrPublicCareersView,
  type HrScorecardSummaryResult,
  type HrScorecardView,
  type HrScorecardWritten,
  type HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  DomainError,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import type { AuthUser } from '../src/auth.ts';
import { ConcurrencyLimiter } from '../src/concurrency.ts';
import { loadConfig } from '../src/config.ts';
import type { ConversationReader } from '../src/conversations-ai.ts';
import { createHttpApp } from '../src/http.ts';
import { sniffCareersCvMimeType } from '../src/hr-careers-http.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function createInMemoryBlobStore() {
  const blobs = new Map<string, { bytes: Uint8Array; generation: string }>();
  const store: BlobStore = {
    put: async (key, bytes) => {
      const generation = `content:${sha256Hex(bytes)}`;
      blobs.set(key, { bytes: new Uint8Array(bytes), generation });
      return generation;
    },
    get: async (key, _generation, maxBytes) => {
      const entry = blobs.get(key);
      if (!entry) throw new Error(`missing blob: ${key}`);
      if (maxBytes !== undefined && entry.bytes.byteLength > maxBytes) {
        throw new Error(`blob exceeds cap: ${key}`);
      }
      return new Uint8Array(entry.bytes);
    },
    delete: async (key) => {
      blobs.delete(key);
    },
  };
  return { store, blobs };
}

function makeStoredZip(entries: ReadonlyArray<{ name: string; data: string }>, zipComment = ''): Uint8Array {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const dataBuf = Buffer.from(entry.data, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(dataBuf.byteLength, 18);
    local.writeUInt32LE(dataBuf.byteLength, 22);
    local.writeUInt16LE(nameBuf.byteLength, 26);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(dataBuf.byteLength, 20);
    central.writeUInt32LE(dataBuf.byteLength, 24);
    central.writeUInt16LE(nameBuf.byteLength, 28);
    central.writeUInt32LE(offset, 42);

    localParts.push(local, nameBuf, dataBuf);
    centralParts.push(central, nameBuf);
    offset += local.byteLength + nameBuf.byteLength + dataBuf.byteLength;
  }
  const centralBuf = Buffer.concat(centralParts);
  const commentBuf = Buffer.from(zipComment, 'utf8');
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(commentBuf.byteLength, 20);
  return new Uint8Array(Buffer.concat([...localParts, centralBuf, eocd, commentBuf]));
}

suite('HR Stage 7F careers portal, referrals, interview scorecards, Offer PDF, and Ly AI (#5383)', () => {
  const dbName = `ludy_test_hr7f_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let pool: pg.Pool;
  let rt: Runtime;
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const person = (roleName: 'owner' | 'admin' | 'member' | 'viewer', displayName: string) =>
      upsertIdentity(createDb(pool), {
        issuer: 'hr7f',
        subject: `${roleName}-${tag}`,
        email: `${roleName}-${tag}@hr.test`,
        name: displayName,
      });
    const owner = await person('owner', 'Tran Chu Doanh Nghiep');
    const admin = await person('admin', 'Le Quan Tri HR');
    const member = await person('member', 'Pham Nhan Vien');
    const viewer = await person('viewer', 'Hoang Xem');
    const { orgId, slug } = await createOrg(rt, asUser(owner), `Cong ty Stage7F ${tag}`);
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
        [orgId, admin, member, viewer],
      ),
    );
    const exec = <O>(
      userId: string,
      name: string,
      input: unknown = {},
      actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(userId),
    ) => rt.execute<O>(name, input, { actor, orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });
    return { orgId, slug, owner, admin, member, viewer, exec, query };
  }

  function makeHttp(
    o: Awaited<ReturnType<typeof setupOrg>>,
    opts?: {
      blobStore?: BlobStore;
      entitled?: boolean;
      conversationReader?: ConversationReader;
    },
  ) {
    const nowS = Math.floor(Date.now() / 1000);
    const users = new Map<string, AuthUser>(
      [o.owner, o.admin, o.member, o.viewer].map((id) => [
        id,
        { userId: id, email: '', name: null, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: nowS },
      ]),
    );
    const { store } = createInMemoryBlobStore();
    const activeStore = opts?.blobStore ?? store;
    const app = createHttpApp({
      exports: new ConcurrencyLimiter({ total: 2, perKey: 2 }),
      config: loadConfig({
        DATABASE_URL: appUrl,
        AUTH_JWT_SECRET: 'test-only-jwt-secret-for-hr-stage7f-5383',
        AUTH_ISSUER: 'test-auth',
        WEB_DIST: '/nonexistent',
        EXPORT_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      }),
      runtime: rt,
      store: activeStore,
      billing: {
        entitlements: async () => (opts?.entitled === false ? [] : ['full']),
      },
      authenticate: async (header) => {
        const token = String(header ?? '').replace('Bearer ', '');
        const user = users.get(token);
        if (!user) throw new DomainError('UNAUTHENTICATED', 401, 'unauthenticated');
        return user;
      },
      pool,
      aiEnabled: opts?.conversationReader !== undefined,
      ...(opts?.conversationReader ? { conversationReader: opts.conversationReader } : {}),
    });

    const rpc = async <T>(path: string, token: string, input: unknown, slug = o.slug) => {
      const res = await app.request(`/api/rpc/${path}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'x-ludy-org': slug,
        },
        body: JSON.stringify({ json: input }),
      });
      const raw = (await res.json().catch(() => null)) as ({ json?: T } & Record<string, unknown>) | null;
      return {
        status: res.status,
        body: (raw && 'json' in raw ? raw.json : raw) as T & Record<string, unknown>,
      };
    };

    return { app, rpc };
  }

  beforeAll(async () => {
    const rootDb = new pg.Client({ connectionString: ADMIN });
    await rootDb.connect();
    await rootDb.query(`CREATE DATABASE ${dbName}`);
    await rootDb.end();
    const url = new URL(ADMIN as string);
    url.pathname = `/${dbName}`;
    adminUrl = url.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const appConn = new URL(adminUrl);
    appConn.username = 'ludy_app';
    appConn.password = 'test-app-pw';
    appUrl = appConn.toString();
    pool = createPool({ connectionString: appUrl, max: 6 });
    rt = new Runtime(createDb(pool), {
      manifests: TEST_MANIFESTS,
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (ADMIN) {
      const rootDb = new pg.Client({ connectionString: ADMIN });
      await rootDb.connect();
      await rootDb.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootDb.end();
    }
  });

  it('serves opt-in public careers with opaque 404, enforces PDPL consent and magic-byte CV checks, records referrals, and deletes CV blob on PDPL erase', async () => {
    const o = await setupOrg();
    const other = await setupOrg();
    const { store, blobs } = createInMemoryBlobStore();
    const { app, rpc } = makeHttp(o, { blobStore: store });

    // Seed an active employee in org `o` and another in `other` to test referral scoping.
    const referrer = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Doan Gioi Thieu Noi Bo',
      jobTitle: 'Senior Engineer',
      employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '15000000' },
    });
    const foreignReferrer = await other.exec<HrWritten>(other.owner, 'hr.payroll.employee.add', {
      displayName: 'Nguoi Ngoai To Chuc',
      employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '15000000' },
    });

    // Opening defaults to publicEnabled = false -> /api/hr/careers/:orgSlug returns opaque 404.
    const privateOpening = await o.exec<HrOpeningWritten>(o.owner, 'hr.recruiting.opening.add', {
      title: 'Vi tri Noi bo',
      contractType: 'indefinite',
      region: 'I',
    });
    const resUnpublished = await app.request(`/api/hr/careers/${o.slug}`);
    expect(resUnpublished.status).toBe(404);
    expect(resUnpublished.headers.get('cache-control')).toBe('no-store');
    expect(resUnpublished.headers.get('referrer-policy')).toBe('no-referrer');
    expect(resUnpublished.headers.get('x-content-type-options')).toBe('nosniff');

    // Query-string credentials must be rejected with 400.
    const resQueryToken = await app.request(`/api/hr/careers/${o.slug}?token=secret`);
    expect(resQueryToken.status).toBe(400);

    // Publish a second opening with publicEnabled = true.
    const pubOpening = await o.exec<HrOpeningWritten>(o.owner, 'hr.recruiting.opening.add', {
      title: 'Ky su Phan mem Fullstack',
      departmentName: 'Ky thuat',
      contractType: 'indefinite',
      region: 'I',
      budgetMinWage: '22000000',
      budgetMaxWage: '35000000',
      requiredSkills: ['TypeScript', 'PostgreSQL', 'React'],
      publicEnabled: true,
      workLocation: 'Quan 1, TP. Ho Chi Minh',
      publicDescription: 'Xay dung nen tang van hanh doanh nghiep cho SME Viet Nam.',
    });

    const resPublished = await app.request(`/api/hr/careers/${o.slug}`);
    expect(resPublished.status).toBe(200);
    const view = (await resPublished.json()) as HrPublicCareersView;
    expect(view.orgSlug).toBe(o.slug);
    expect(view.openings).toHaveLength(1);
    expect(view.openings[0]?.id).toBe(pubOpening.openingId);
    expect(view.openings[0]?.workLocation).toBe('Quan 1, TP. Ho Chi Minh');

    // Applying to the unpublished opening returns identical opaque 404.
    const resPrivateApply = await app.request(`/api/hr/careers/${o.slug}/${privateOpening.openingId}/apply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        displayName: 'Nguyen Ung Vien',
        email: 'uv@hr.test',
        pdplConsent: true,
      }),
    });
    expect(resPrivateApply.status).toBe(404);

    // Unentitled billing returns identical opaque 404.
    const unentitledHttp = makeHttp(o, { blobStore: store, entitled: false });
    expect((await unentitledHttp.app.request(`/api/hr/careers/${o.slug}`)).status).toBe(404);
    expect(
      (
        await unentitledHttp.app.request(`/api/hr/careers/${o.slug}/${pubOpening.openingId}/apply`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ displayName: 'Nguyen Ung Vien', email: 'uv@hr.test', pdplConsent: true }),
        })
      ).status,
    ).toBe(404);

    // Turning off HR app for the org returns identical opaque 404 via ludy_kernel.org_app_on.
    await o.exec(o.owner, 'kernel.org.set_app', { module: 'hr', enabled: false });
    expect((await app.request(`/api/hr/careers/${o.slug}`)).status).toBe(404);
    await o.exec(o.owner, 'kernel.org.set_app', { module: 'hr', enabled: true });

    // Missing PDPL 91/2025/QH15 consent is rejected with 422 HR_PDPL_CONSENT_REQUIRED.
    const resNoConsent = await app.request(`/api/hr/careers/${o.slug}/${pubOpening.openingId}/apply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        displayName: 'Nguyen Khong Dong Y',
        email: 'noconsent@hr.test',
        pdplConsent: false,
      }),
    });
    expect(resNoConsent.status).toBe(422);
    expect(((await resNoConsent.json()) as { code?: string }).code).toBe('HR_PDPL_CONSENT_REQUIRED');

    // Spoofed executable disguised as PDF is rejected by magic-byte sniffer with 415 and leaves zero blobs.
    const badForm = new FormData();
    badForm.set(
      'payload',
      JSON.stringify({
        displayName: 'Ung Vien Tep Loi',
        email: 'badcv@hr.test',
        pdplConsent: true,
      }),
    );
    badForm.set('cv', new File(['MZ-fake-executable-bytes'], 'resume.pdf', { type: 'application/pdf' }));
    const resBadCv = await app.request(`/api/hr/careers/${o.slug}/${pubOpening.openingId}/apply`, {
      method: 'POST',
      body: badForm,
    });
    expect(resBadCv.status).toBe(415);
    expect(blobs.size).toBe(0);

    // DOCX sniffer requires real ZIP Central Directory entries ([Content_Types].xml + word/document.xml) and rejects spoofed ZIP substrings.
    const docxMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    const validDocxZip = makeStoredZip([
      { name: '[Content_Types].xml', data: '<Types/>' },
      { name: 'word/document.xml', data: '<w:document/>' },
    ]);
    expect(sniffCareersCvMimeType(validDocxZip, docxMime, 'resume.docx')).toBe(docxMime);
    const spoofedZip = makeStoredZip(
      [
        { name: 'payload.bin', data: 'unrelated bytes mentioning word/document.xml and [Content_Types].xml' },
        { name: 'readme.txt', data: 'not an office document' },
      ],
      'word/document.xml',
    );
    expect(sniffCareersCvMimeType(spoofedZip, docxMime, 'spoofed.docx')).toBeNull();
    const spoofedDocxForm = new FormData();
    spoofedDocxForm.set(
      'payload',
      JSON.stringify({ displayName: 'Ung Vien Zip Gia', email: 'badzip@hr.test', pdplConsent: true }),
    );
    spoofedDocxForm.set('cv', new File([Buffer.from(spoofedZip)], 'spoofed.docx', { type: docxMime }));
    const resSpoofedDocx = await app.request(`/api/hr/careers/${o.slug}/${pubOpening.openingId}/apply`, {
      method: 'POST',
      body: spoofedDocxForm,
    });
    expect(resSpoofedDocx.status).toBe(415);
    expect(blobs.size).toBe(0);

    // Valid multipart application with PDF CV + internal employee referral succeeds (201).
    const validPdfText = '%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n';
    const validPdfBytes = Buffer.from(validPdfText, 'utf8');
    const goodForm = new FormData();
    goodForm.set(
      'payload',
      JSON.stringify({
        displayName: 'Vo Minh Anh',
        email: 'minhanh@hr.test',
        phone: '0901234567',
        yearsExperience: 4,
        matchedSkills: ['TypeScript', 'PostgreSQL'],
        expectedWage: '28000000',
        notes: 'San sang nhan viec trong thang sau.',
        referredByEmployeeId: referrer.employeeId,
        pdplConsent: true,
      }),
    );
    goodForm.set('cv', new File([validPdfText], 'Vo-Minh-Anh-CV.pdf', { type: 'application/pdf' }));

    const resGoodApply = await app.request(`/api/hr/careers/${o.slug}/${pubOpening.openingId}/apply`, {
      method: 'POST',
      body: goodForm,
    });
    expect(resGoodApply.status).toBe(201);
    const applied = (await resGoodApply.json()) as HrPublicCareersApplyResult;
    expect(applied.candidateId).toMatch(/^[0-9a-f-]{36}$/);
    expect(blobs.size).toBe(1);

    // Foreign referrerEmployeeId does not leak cross-org existence and falls back to source = 'direct'.
    const resForeignRef = await app.request(`/api/hr/careers/${o.slug}/${pubOpening.openingId}/apply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        displayName: 'Dang Ung Vien Truc Tiep',
        email: 'direct@hr.test',
        referredByEmployeeId: foreignReferrer.employeeId,
        pdplConsent: true,
      }),
    });
    expect(resForeignRef.status).toBe(201);
    const directApplied = (await resForeignRef.json()) as HrPublicCareersApplyResult;

    const candDetail = await o.query<HrCandidateView>(o.owner, 'hr.recruiting.candidate.get', {
      candidateId: applied.candidateId,
    });
    expect(candDetail.source).toBe('referral');
    expect(candDetail.referredByEmployeeId).toBe(referrer.employeeId);
    expect(candDetail.referredByEmployeeName).toBe('Doan Gioi Thieu Noi Bo');
    expect(candDetail.appliedViaCareers).toBe(true);
    expect(candDetail.pdplConsentedAt).toBeTruthy();
    expect(candDetail.hasCv).toBe(true);
    expect(candDetail.cvFilename).toBe('Vo-Minh-Anh-CV.pdf');

    const directDetail = await o.query<HrCandidateView>(o.owner, 'hr.recruiting.candidate.get', {
      candidateId: directApplied.candidateId,
    });
    expect(directDetail.source).toBe('direct');
    expect(directDetail.referredByEmployeeId).toBeNull();

    // Non-admin member cannot download CV (403); admin/owner downloads integrity-verified CV bytes.
    const memberCv = await rpc<HrCandidateCvResult>('hr/recruiting/candidates/cvDownload', o.member, {
      candidateId: applied.candidateId,
    });
    expect(memberCv.status).toBe(403);

    const adminCv = await rpc<HrCandidateCvResult>('hr/recruiting/candidates/cvDownload', o.admin, {
      candidateId: applied.candidateId,
    });
    expect(adminCv.status).toBe(200);
    expect(adminCv.body.filename).toBe('Vo-Minh-Anh-CV.pdf');
    expect(Buffer.from(adminCv.body.cvBase64, 'base64').equals(validPdfBytes)).toBe(true);

    // Concurrent identical-CV upload where one request is rejected in DB (hourly per-email cap) never deletes the shared content-addressed blob (#5009).
    for (let i = 0; i < 5; i++) {
      await o.exec(o.admin, 'hr.recruiting.candidate.add', {
        openingId: pubOpening.openingId,
        displayName: 'Ung Vien Gioi Han',
        email: 'capped@hr.test',
      });
    }
    const sharedPdfText = '%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n%%EOF\n';
    const sharedPdfBytes = Buffer.from(sharedPdfText, 'utf8');
    const makeSharedCvForm = (displayName: string, email: string) => {
      const f = new FormData();
      f.set('payload', JSON.stringify({ displayName, email, pdplConsent: true }));
      f.set('cv', new File([sharedPdfText], 'Shared-CV.pdf', { type: 'application/pdf' }));
      return f;
    };
    const [resCappedApply, resConcurrentApply] = await Promise.all([
      app.request(`/api/hr/careers/${o.slug}/${pubOpening.openingId}/apply`, {
        method: 'POST',
        body: makeSharedCvForm('Ung Vien Gioi Han', 'capped@hr.test'),
      }),
      app.request(`/api/hr/careers/${o.slug}/${pubOpening.openingId}/apply`, {
        method: 'POST',
        body: makeSharedCvForm('Tran Song Song', 'concurrent@hr.test'),
      }),
    ]);
    expect(resCappedApply.status).toBe(429);
    expect(resConcurrentApply.status).toBe(201);
    const concurrentApplied = (await resConcurrentApply.json()) as HrPublicCareersApplyResult;
    const concurrentCv = await rpc<HrCandidateCvResult>('hr/recruiting/candidates/cvDownload', o.admin, {
      candidateId: concurrentApplied.candidateId,
    });
    expect(concurrentCv.status).toBe(200);
    expect(Buffer.from(concurrentCv.body.cvBase64, 'base64').equals(sharedPdfBytes)).toBe(true);

    // Move candidates to 'rejected' and run PDPL erasure via RPC -> scrubs PII AND deletes CV blobs from BlobStore.
    await o.exec(o.admin, 'hr.recruiting.candidate.move_stage', {
      candidateId: concurrentApplied.candidateId,
      toStage: 'rejected',
    });
    const eraseConcurrentRes = await rpc<HrCandidateEraseResult>('hr/recruiting/candidates/erase', o.owner, {
      candidateId: concurrentApplied.candidateId,
    });
    expect(eraseConcurrentRes.status).toBe(200);
    await o.exec(o.admin, 'hr.recruiting.candidate.move_stage', {
      candidateId: applied.candidateId,
      toStage: 'rejected',
    });
    const eraseRes = await rpc<HrCandidateEraseResult>('hr/recruiting/candidates/erase', o.owner, {
      candidateId: applied.candidateId,
    });
    expect(eraseRes.status).toBe(200);
    expect(blobs.size).toBe(0);

    const erasedDetail = await o.query<HrCandidateView>(o.owner, 'hr.recruiting.candidate.get', {
      candidateId: applied.candidateId,
    });
    expect(erasedDetail.displayName).toBe(HR_ERASED_NAME);
    expect(erasedDetail.hasCv).toBe(false);
    expect(erasedDetail.referredByEmployeeId).toBeNull();
  });

  it('manages 3-to-5-criterion scorecards, pseudonymized C1 Ly summary, Ly JD draft, and Offer Letter PDF with human approval gate', async () => {
    const o = await setupOrg();

    const jdSpy = vi.fn<NonNullable<ConversationReader['hrJdDraft']>>(async (input) => ({
      summary: `Mo ta cong viec cho vi tri ${input.title}.`,
      responsibilities: ['Phat trien tinh nang backend va frontend', 'Phoi hop cung doi san pham', 'Bao dam chat luong he thong'],
      requirements: ['Kinh nghiem TypeScript va SQL', 'Tu duy he thong tot'],
      benefits: ['Bao hiem day du theo Luat Lao dong', 'Moi truong linh hoat'],
      fullText: `Mo ta cong viec cho vi tri ${input.title}.\n\nTrach nhiem:\n- Phat trien tinh nang backend va frontend`,
      tainted: true,
      humanApprovalRequired: true,
      ai: { ok: true, reason: 'ok' },
    }));

    const scorecardPrompts: unknown[] = [];
    const scorecardSpy = vi.fn<NonNullable<ConversationReader['hrScorecardSummary']>>(async (input) => {
      scorecardPrompts.push(input);
      return {
        alias: 'C1',
        scorecardCount: input.scorecards.length,
        overallAverageScore: '4.17',
        consensusSignal: 'aligned_positive',
        recommendationCounts: { strong_yes: 1, yes: 1, neutral: 0, no: 0 },
        criterionAverages: [],
        summary: 'Ung vien C1 dat 4.17/5 qua 2 phieu danh gia voi tin hieu tich cuc.',
        highlights: ['Ky nang chuyen mon vung (4.50/5)'],
        concerns: ['Can trao doi them ve lo trinh nhan viec'],
        followUpQuestions: ['Xac nhan ngay bat dau du kien cua C1?'],
        autoRejected: false,
        humanDecisionRequired: true,
        ai: { ok: true, reason: 'ok' },
      };
    });

    const { rpc: rpcNoAi } = makeHttp(o);
    const { rpc: rpcWithAi } = makeHttp(o, {
      conversationReader: {
        intents: async () => [],
        rank: async () => [],
        rankCompanies: async () => [],
        hrJdDraft: jdSpy,
        hrScorecardSummary: scorecardSpy,
      },
    });

    // Non-admin member cannot invoke Ly JD draft (403 even with AI off).
    const memberJd = await rpcNoAi<HrJdDraftResult>('hr/recruiting/jdDraft', o.member, {
      title: 'Chuyen vien Nhan su',
    });
    expect(memberJd.status).toBe(403);

    // Deterministic JD template works when AI is off (`ai.reason === 'off'`).
    const offJd = await rpcNoAi<HrJdDraftResult>('hr/recruiting/jdDraft', o.admin, {
      title: 'Chuyen vien Nhan su',
      departmentName: 'Hanh chinh - Nhan su',
      requiredSkills: ['BHXH', 'Luat Lao dong'],
    });
    expect(offJd.status).toBe(200);
    expect(offJd.body.ai).toEqual({ ok: false, reason: 'off' });
    expect(offJd.body.humanApprovalRequired).toBe(true);
    expect(offJd.body.fullText.length).toBeGreaterThan(20);

    // Metered Ly JD draft when AI is enabled.
    const aiJd = await rpcWithAi<HrJdDraftResult>('hr/recruiting/jdDraft', o.admin, {
      title: 'Chuyen vien Nhan su',
      requiredSkills: ['BHXH'],
    });
    expect(aiJd.status).toBe(200);
    expect(aiJd.body.ai).toEqual({ ok: true, reason: 'ok' });
    expect(jdSpy).toHaveBeenCalledTimes(1);

    // Create opening and candidate.
    const opening = await o.exec<HrOpeningWritten>(o.owner, 'hr.recruiting.opening.add', {
      title: 'Chuyen vien Nhan su',
      departmentName: 'Nhan su',
      contractType: 'fixed_term',
      region: 'I',
      publicEnabled: true,
      workLocation: 'Ha Noi',
      publicDescription: aiJd.body.fullText,
    });
    const openingsList = await o.query<HrOpeningView[]>(o.owner, 'hr.recruiting.opening.list', {});
    expect(openingsList.find((x) => x.id === opening.openingId)?.publicEnabled).toBe(true);

    const candidateRes = await rpcWithAi<{ candidateId: string }>('hr/recruiting/candidates/add', o.admin, {
      openingId: opening.openingId,
      displayName: 'Bui Thi Bich Ngoc',
      email: 'bichngoc@hr.test',
      phone: '0987654321',
      expectedWage: '18000000',
    });
    expect(candidateRes.status).toBe(200);
    const candidateId = candidateRes.body.candidateId;
    await o.exec(o.admin, 'hr.recruiting.candidate.move_stage', {
      candidateId,
      toStage: 'interview',
    });

    // Scorecard validation refuses < 3 criteria (400/422).
    const tooFewRes = await rpcWithAi('hr/recruiting/scorecards/create', o.admin, {
      candidateId,
      criteria: [
        { key: 'skill', label: 'Chuyen mon', score: 4 },
        { key: 'comm', label: 'Giao tiep', score: 4 },
      ],
      recommendation: 'yes',
    });
    expect([400, 422]).toContain(tooFewRes.status);

    // Create 2 scorecards (owner + admin) with 3 criteria each.
    const sc1 = await rpcWithAi<HrScorecardWritten>('hr/recruiting/scorecards/create', o.owner, {
      candidateId,
      interviewerUserId: o.owner,
      criteria: [
        { key: 'role_skill', label: 'Ky nang chuyen mon', score: 5 },
        { key: 'problem_solving', label: 'Giai quyet tinh huong', score: 4 },
        { key: 'team_fit', label: 'Hop tac doi ngu', score: 4 },
      ],
      recommendation: 'strong_yes',
      notes: 'Nam vung quy dinh BHXH va thang bang luong.',
    });
    expect(sc1.status).toBe(200);

    const sc2 = await rpcWithAi<HrScorecardWritten>('hr/recruiting/scorecards/create', o.admin, {
      candidateId,
      interviewerUserId: o.admin,
      criteria: [
        { key: 'role_skill', label: 'Ky nang chuyen mon', score: 4 },
        { key: 'problem_solving', label: 'Giai quyet tinh huong', score: 4 },
        { key: 'team_fit', label: 'Hop tac doi ngu', score: 4 },
      ],
      recommendation: 'yes',
    });
    expect(sc2.status).toBe(200);

    const scorecards = await rpcWithAi<HrScorecardView[]>('hr/recruiting/scorecards/list', o.admin, { candidateId });
    expect(scorecards.status).toBe(200);
    expect(scorecards.body).toHaveLength(2);

    // Deterministic scorecard summary works when AI is off.
    const offSummary = await rpcNoAi<HrScorecardSummaryResult>('hr/recruiting/scorecards/summary', o.admin, {
      candidateId,
    });
    expect(offSummary.status).toBe(200);
    expect(offSummary.body.alias).toBe('C1');
    expect(offSummary.body.scorecardCount).toBe(2);
    expect(offSummary.body.overallAverageScore).toBe('4.17');
    expect(offSummary.body.consensusSignal).toBe('aligned_positive');
    expect(offSummary.body.autoRejected).toBe(false);
    expect(offSummary.body.humanDecisionRequired).toBe(true);
    expect(offSummary.body.ai).toEqual({ ok: false, reason: 'off' });

    // AI scorecard summary passes ONLY pseudonymized alias C1 & I1/I2 with zero candidate/interviewer PII.
    const aiSummary = await rpcWithAi<HrScorecardSummaryResult>('hr/recruiting/scorecards/summary', o.admin, {
      candidateId,
      includeNotes: false,
    });
    expect(aiSummary.status).toBe(200);
    expect(aiSummary.body.ai).toEqual({ ok: true, reason: 'ok' });
    const serializedPrompt = JSON.stringify(scorecardPrompts[0]);
    expect(serializedPrompt).not.toContain('Bui Thi Bich Ngoc');
    expect(serializedPrompt).not.toContain('bichngoc@hr.test');
    expect(serializedPrompt).not.toContain('0987654321');
    expect(serializedPrompt).not.toContain('Tran Chu Doanh Nghiep');
    expect(serializedPrompt).not.toContain('Le Quan Tri HR');

    // Leak guard falls back cleanly with ai.reason = 'refused'.
    scorecardSpy.mockRejectedValueOnce(new PayrollPromptLeakError());
    const refusedSummary = await rpcWithAi<HrScorecardSummaryResult>('hr/recruiting/scorecards/summary', o.admin, {
      candidateId,
    });
    expect(refusedSummary.status).toBe(200);
    expect(refusedSummary.body.ai).toEqual({ ok: false, reason: 'refused' });

    // HR module AI kill switch stops both jdDraft and scorecardSummary without invoking the model.
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, engaged_by) VALUES ($1, 'module', 'hr', $2)`,
        [o.orgId, o.owner],
      ),
    );
    const jdCallsBeforeKill = jdSpy.mock.calls.length;
    const scCallsBeforeKill = scorecardSpy.mock.calls.length;

    const killedJd = await rpcWithAi<HrJdDraftResult>('hr/recruiting/jdDraft', o.admin, {
      title: 'Chuyen vien Nhan su',
      contractType: 'fixed_term',
      requiredSkills: ['BHXH'],
    });
    expect(killedJd.status).toBe(200);
    expect(killedJd.body.ai).toEqual({ ok: false, reason: 'off' });
    expect(jdSpy.mock.calls.length).toBe(jdCallsBeforeKill);

    const killedSummary = await rpcWithAi<HrScorecardSummaryResult>('hr/recruiting/scorecards/summary', o.admin, {
      candidateId,
    });
    expect(killedSummary.status).toBe(200);
    expect(killedSummary.body.ai).toEqual({ ok: false, reason: 'off' });
    expect(scorecardSpy.mock.calls.length).toBe(scCallsBeforeKill);

    await withAdmin((c) =>
      c.query(
        `UPDATE ludy_kernel.kill_switch SET released_by = $2, released_at = now() WHERE org_id = $1 AND released_at IS NULL`,
        [o.orgId, o.owner],
      ),
    );

    // Offer Letter lifecycle: create draft -> cannot export PDF or mark 'sent' before human approval -> approve -> PDF -> mark 'sent' & 'accepted'.
    const offerCreated = await rpcWithAi<HrJobOfferWritten>('hr/recruiting/offers/create', o.admin, {
      candidateId,
      jobTitle: 'Chuyen vien Nhan su Tong hop',
      departmentName: 'Nhan su',
      contractType: 'fixed_term',
      offeredBaseWage: '18500000',
      allowancesWage: '1500000',
      probationWage: '15725000',
      probationMonths: 2,
      startOn: '2027-05-03',
      expiresOn: '2027-04-25',
      notes: 'Phu cap an trua va dien thoai hang thang.',
    });
    expect(offerCreated.status).toBe(200);
    expect(offerCreated.body.status).toBe('draft');
    expect(offerCreated.body.offerNumber.length).toBeGreaterThan(2);

    // Draft offers can be edited; exporting Offer Letter PDF or marking 'sent' before human approval is refused with 409 HR_OFFER_APPROVAL_REQUIRED.
    const draftUpdated = await rpcWithAi<HrJobOfferWritten>('hr/recruiting/offers/update', o.admin, {
      offerId: offerCreated.body.offerId,
      offeredBaseWage: '18500000',
      notes: 'Phu cap an trua, gui xe va dien thoai hang thang.',
    });
    expect(draftUpdated.status).toBe(200);
    expect(draftUpdated.body.status).toBe('draft');

    const prematurePdf = await rpcWithAi('hr/recruiting/offers/pdf', o.admin, {
      offerId: offerCreated.body.offerId,
      includeSignTags: true,
    });
    expect(prematurePdf.status).toBe(409);
    expect((prematurePdf.body as { code?: string }).code).toBe('HR_OFFER_APPROVAL_REQUIRED');

    const prematureSend = await rpcWithAi('hr/recruiting/offers/markStatus', o.admin, {
      offerId: offerCreated.body.offerId,
      status: 'sent',
    });
    expect(prematureSend.status).toBe(409);
    expect((prematureSend.body as { code?: string }).code).toBe('HR_OFFER_APPROVAL_REQUIRED');

    // Human approval advances candidate to 'offer' stage and syncs agreedWage + plannedStartOn.
    const approvedOffer = await rpcWithAi<HrJobOfferWritten>('hr/recruiting/offers/approve', o.owner, {
      offerId: offerCreated.body.offerId,
    });
    expect(approvedOffer.status).toBe(200);
    expect(approvedOffer.body.status).toBe('approved');

    // Editing an already-approved offer is refused with 409 HR_OFFER_IMMUTABLE so candidate agreedWage/plannedStartOn never drift.
    const approvedEditRefused = await rpcWithAi('hr/recruiting/offers/update', o.admin, {
      offerId: offerCreated.body.offerId,
      offeredBaseWage: '22000000',
    });
    expect(approvedEditRefused.status).toBe(409);
    expect((approvedEditRefused.body as { code?: string }).code).toBe('HR_OFFER_IMMUTABLE');

    const candAfterOffer = await o.query<HrCandidateView>(o.owner, 'hr.recruiting.candidate.get', { candidateId });
    expect(candAfterOffer.stage).toBe('offer');
    expect(candAfterOffer.agreedWage).toBe('18500000.00');
    expect(candAfterOffer.plannedStartOn).toBe('2027-05-03');

    // Render Offer Letter PDF (deterministic decimal.js compensation, valid %PDF-1.7 header, zero em dashes).
    const pdfRes = await rpcWithAi<HrJobOfferPdfResult>('hr/recruiting/offers/pdf', o.admin, {
      offerId: offerCreated.body.offerId,
      includeSignTags: true,
    });
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.body.contentType).toBe('application/pdf');
    expect(pdfRes.body.totalMonthlyCompensation).toBe('20000000');
    const pdfText = Buffer.from(pdfRes.body.pdfBase64, 'base64').toString('latin1');
    expect(pdfText.startsWith('%PDF-1.7')).toBe(true);
    expect(pdfText).not.toContain('\u2014');

    // Mark 'sent' (manual download/delivery, zero outbound email per #2536) and then 'accepted'.
    const sentOffer = await rpcWithAi<HrJobOfferWritten>('hr/recruiting/offers/markStatus', o.admin, {
      offerId: offerCreated.body.offerId,
      status: 'sent',
    });
    expect(sentOffer.status).toBe(200);
    expect(sentOffer.body.status).toBe('sent');

    const acceptedOffer = await rpcWithAi<HrJobOfferWritten>('hr/recruiting/offers/markStatus', o.admin, {
      offerId: offerCreated.body.offerId,
      status: 'accepted',
    });
    expect(acceptedOffer.status).toBe(200);
    expect(acceptedOffer.body.status).toBe('accepted');

    const offerRows = await rpcWithAi<HrJobOfferView[]>('hr/recruiting/offers/list', o.admin, { candidateId });
    expect(offerRows.status).toBe(200);
    expect(offerRows.body[0]?.status).toBe('accepted');

    // Voided offers also refuse official PDF export with 409 HR_OFFER_ALREADY_VOIDED.
    const secondOffer = await rpcWithAi<HrJobOfferWritten>('hr/recruiting/offers/create', o.admin, {
      candidateId,
      jobTitle: 'Chuyen vien Nhan su Tong hop',
      contractType: 'fixed_term',
      offeredBaseWage: '19000000',
      startOn: '2027-05-10',
    });
    expect(secondOffer.status).toBe(200);

    // Approving a second offer while an active ('approved' | 'sent' | 'accepted') offer exists is refused with 409 HR_OFFER_ACTIVE_EXISTS.
    const duplicateActiveApprove = await rpcWithAi('hr/recruiting/offers/approve', o.owner, {
      offerId: secondOffer.body.offerId,
    });
    expect(duplicateActiveApprove.status).toBe(409);
    expect((duplicateActiveApprove.body as { code?: string }).code).toBe('HR_OFFER_ACTIVE_EXISTS');

    const voidedRes = await rpcWithAi<HrJobOfferWritten>('hr/recruiting/offers/markStatus', o.admin, {
      offerId: secondOffer.body.offerId,
      status: 'voided',
    });
    expect(voidedRes.status).toBe(200);
    const voidedPdf = await rpcWithAi('hr/recruiting/offers/pdf', o.admin, {
      offerId: secondOffer.body.offerId,
    });
    expect(voidedPdf.status).toBe(409);
    expect((voidedPdf.body as { code?: string }).code).toBe('HR_OFFER_ALREADY_VOIDED');

    // Once a candidate is hired, stale draft offers cannot be edited/approved and new offers cannot be created (409 HR_CANDIDATE_ALREADY_HIRED).
    const staleDraftOffer = await rpcWithAi<HrJobOfferWritten>('hr/recruiting/offers/create', o.admin, {
      candidateId,
      jobTitle: 'Chuyen vien Nhan su Tong hop',
      contractType: 'fixed_term',
      offeredBaseWage: '25000000',
      startOn: '2027-06-01',
    });
    expect(staleDraftOffer.status).toBe(200);
    await rpcWithAi('hr/recruiting/offers/markStatus', o.admin, {
      offerId: offerCreated.body.offerId,
      status: 'voided',
    });
    const hiredRes = await rpcWithAi('hr/recruiting/candidates/hire', o.admin, {
      candidateId,
      termMonths: 12,
    });
    expect(hiredRes.status).toBe(200);

    const hiredApproveRefused = await rpcWithAi('hr/recruiting/offers/approve', o.owner, {
      offerId: staleDraftOffer.body.offerId,
    });
    expect(hiredApproveRefused.status).toBe(409);
    expect((hiredApproveRefused.body as { code?: string }).code).toBe('HR_CANDIDATE_ALREADY_HIRED');

    const hiredCreateRefused = await rpcWithAi('hr/recruiting/offers/create', o.admin, {
      candidateId,
      jobTitle: 'Chuyen vien Nhan su Tong hop',
      contractType: 'fixed_term',
      offeredBaseWage: '26000000',
      startOn: '2027-06-15',
    });
    expect(hiredCreateRefused.status).toBe(409);
    expect((hiredCreateRefused.body as { code?: string }).code).toBe('HR_CANDIDATE_ALREADY_HIRED');
  });
});
