// SPDX-License-Identifier: AGPL-3.0-only
// Integration tests on real PostgreSQL 17 + LocalDiskStore for cross-route / multi-pod org/ orphan GC (#5009):
//   1. A failed or rejected upload (e.g. FILE_SOURCE_CONFLICT, FILE_IS_DOCUMENT, or mid-flight token invalidation)
//      NEVER deletes a concurrently referenced org/<orgId>/<sha256> blob across routes or pods.
//   2. Unreferenced orphan org/ blobs stay protected inside ORG_ORPHAN_MAX_AGE_HOURS (allowing concurrent in-flight
//      duplicate-hash uploads to commit) and are swept by sweepOrgOrphanBlobs once past the grace window.
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import type { ExtractClient } from '@ludy/extract-contract';
import { buildKernelCommands, kernelQueries } from '@ludy/kernel';
import {
  BlobNotFoundError,
  LocalDiskStore,
  Runtime,
  fileKey,
  readVerified,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { pngCrc32, signCommands, signQueries } from '@ludy/mod-sign';
import { createAuthenticator } from '../src/auth.ts';
import { AVAILABLE_MODULES, loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { ORG_ORPHAN_MAX_AGE_HOURS, sweepOrgOrphanBlobs } from '../src/retention.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { runSignAttachmentUpload, runSignDepositNotice } from '../src/sign-link.ts';
import { runSignPdfInspectJob } from '../src/sign-worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const JWT_SIGNING_KEY = 'test-only-jwt-key-for-org-blob-gc-5009-0123456789abcdef';
const ISSUER = 'crove-auth';
const silent = { log: () => {}, error: () => {} };

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const TINY_PNG_BYTES = Uint8Array.from(Buffer.from(TINY_PNG_BASE64, 'base64'));

function makeTaggedPng(tag: string): Uint8Array<ArrayBuffer> {
  const payload = Buffer.from(`Comment\u0000${tag}`, 'latin1');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(payload.byteLength, 0);
  const typeAndData = Buffer.concat([Buffer.from('tEXt', 'latin1'), payload]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(pngCrc32(typeAndData, 0, typeAndData.byteLength), 0);
  const iendOffset = TINY_PNG_BYTES.byteLength - 12;
  const merged = Buffer.concat([
    Buffer.from(TINY_PNG_BYTES.subarray(0, iendOffset)),
    len,
    typeAndData,
    crc,
    Buffer.from(TINY_PNG_BYTES.subarray(iendOffset)),
  ]);
  const out = new Uint8Array(new ArrayBuffer(merged.byteLength));
  out.set(merged);
  return out;
}

const makePdf = (tag: string): Uint8Array<ArrayBuffer> => {
  const buf = Buffer.from(`%PDF-1.4\n% org-gc-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8');
  const out = new Uint8Array(new ArrayBuffer(buf.byteLength));
  out.set(buf);
  return out;
};

const mockExtract: ExtractClient = {
  async extract(kind) {
    if (kind === 'pdf_inspect') {
      return {
        ok: true,
        kind: 'pdf_inspect',
        pageCount: 1,
        pages: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
      } as never;
    }
    throw new Error(`Unexpected extract kind: ${kind}`);
  },
};

const suite = ADMIN ? describe : describe.skip;

suite('safe cross-route & multi-pod org/ orphan blob GC (#5009)', () => {
  const dbName = `ludy_test_org_gc_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let rootDir = '';
  let poolA: pg.Pool;
  let poolB: pg.Pool;
  let workerPool: pg.Pool;
  let dbA: Db;
  let dbB: Db;
  let workerDb: Db;
  let runtimeA: Runtime;
  let runtimeB: Runtime;
  let workerRuntime: Runtime;
  let storeA: LocalDiskStore;
  let storeB: LocalDiskStore;
  let appA: ReturnType<typeof createHttpApp>;
  let appB: ReturnType<typeof createHttpApp>;

  const owner = { subject: randomUUID(), email: 'owner-org-gc@example.com', session: randomUUID(), userId: '' };
  let org = { slug: '', orgId: '' };

  const asOwner = () => ({ type: 'user' as const, userId: owner.userId, sessionId: owner.session, aal: 'aal1' as const });

  async function tokenFor(who: typeof owner) {
    return new SignJWT({
      role: 'authenticated',
      email: who.email,
      session_id: who.session,
      aal: 'aal1',
      is_anonymous: false,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(JWT_SIGNING_KEY));
  }

  async function rpc(app: ReturnType<typeof createHttpApp>, path: string, input: unknown, slug: string | null = org.slug) {
    const response = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await tokenFor(owner)}`,
        'content-type': 'application/json',
        ...(slug ? { 'x-ludy-org': slug } : {}),
      },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const body = (await response.json().catch(() => null)) as ({ json?: unknown } & Record<string, unknown>) | null;
    return { status: response.status, body: (body && 'json' in body ? body.json : body) as Record<string, unknown> };
  }

  async function uploadViaHttp(
    app: ReturnType<typeof createHttpApp>,
    bytes: Uint8Array<ArrayBuffer>,
    filename: string,
    contentType: string,
    purpose: 'document' | 'social' | 'sign_document',
  ) {
    const form = new FormData();
    form.append('file', new File([Buffer.from(bytes)], filename, { type: contentType }));
    form.append('purpose', purpose);
    return app.request('/api/files', {
      method: 'POST',
      headers: { authorization: `Bearer ${await tokenFor(owner)}`, 'x-ludy-org': org.slug },
      body: form,
    });
  }

  async function exists(key: string): Promise<boolean> {
    try {
      await storeA.get(key);
      return true;
    } catch (error) {
      if (error instanceof BlobNotFoundError) return false;
      throw error;
    }
  }

  async function createSendableEnvelope(
    title: string,
    options: { memoToken?: string } = {},
  ): Promise<{ envelopeId: string; attachmentFieldId: string; signatureFieldId: string; token: string }> {
    const pdf = makePdf(`${title}-${randomUUID()}`);
    const uploadRes = await uploadViaHttp(appA, pdf, `${title}.pdf`, 'application/pdf', 'sign_document');
    expect(uploadRes.status).toBe(200);
    const { files } = (await uploadRes.json()) as { files: Array<{ fileId: string }> };

    const created = await runtimeA.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title, routingMode: 'parallel', sourceFileId: files[0]!.fileId, sourceKind: 'standalone' },
      { actor: asOwner(), orgId: org.orgId },
    );
    await runSignPdfInspectJob({ workerDb, runtime: workerRuntime, store: storeA, extract: mockExtract }, { orgId: org.orgId, envelopeId: created.envelopeId });

    if (options.memoToken) {
      await runtimeA.execute(
        'sign.envelope.deposit.set',
        { envelopeId: created.envelopeId, amount: '1000000', memoToken: options.memoToken },
        { actor: asOwner(), orgId: org.orgId },
      );
    }

    const signer = await runtimeA.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: created.envelopeId,
        signerRole: 'signer',
        name: 'Signer GC',
        email: 'signer-gc@example.com',
        deliveryMode: 'link',
        requireEmailOtp: false,
      },
      { actor: asOwner(), orgId: org.orgId },
    );
    await runtimeA.execute(
      'sign.field.set',
      {
        envelopeId: created.envelopeId,
        fields: [
          {
            signerId: signer.signerId,
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.7,
            wNorm: 0.25,
            hNorm: 0.08,
            required: true,
            label: 'Signature',
          },
          {
            signerId: signer.signerId,
            fieldType: 'attachment',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.2,
            wNorm: 0.3,
            hNorm: 0.08,
            required: false,
            label: 'Supporting file',
          },
        ],
      },
      { actor: asOwner(), orgId: org.orgId },
    );
    const detail = await rpc(appA, 'sign/envelope/get', { envelopeId: created.envelopeId });
    const fields = detail.body.fields as Array<{ id: string; fieldType: string }>;
    const sent = await runtimeA.execute<{ links: Array<{ token: string }> }>('sign.envelope.send', { envelopeId: created.envelopeId }, { actor: asOwner(), orgId: org.orgId });
    return {
      envelopeId: created.envelopeId,
      attachmentFieldId: fields.find((f) => f.fieldType === 'attachment')!.id,
      signatureFieldId: fields.find((f) => f.fieldType === 'signature')!.id,
      token: sent.links[0]!.token,
    };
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
    const workerUrl = login('ludy_worker', 'test-worker-pw');

    poolA = createPool({ connectionString: appUrl, max: 4 });
    poolB = createPool({ connectionString: appUrl, max: 4 });
    workerPool = createPool({ connectionString: workerUrl, max: 4 });
    dbA = createDb(poolA);
    dbB = createDb(poolB);
    workerDb = createDb(workerPool);

    rootDir = await mkdtemp(join(tmpdir(), 'ludy-org-gc-'));
    storeA = new LocalDiskStore(rootDir);
    storeB = new LocalDiskStore(rootDir);

    const kernelCmds = buildKernelCommands({ shippedModules: AVAILABLE_MODULES });
    const sharedCommands = [...kernelCmds, ...signCommands];
    const sharedQueries = [...kernelQueries({ inboundDomain: null }), ...signQueries];

    runtimeA = new Runtime(dbA, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register({
      commands: sharedCommands,
      queries: sharedQueries,
    });
    runtimeB = new Runtime(dbB, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register({
      commands: sharedCommands,
      queries: sharedQueries,
    });
    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: sharedCommands,
      queries: sharedQueries,
    });

    const config = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: JWT_SIGNING_KEY,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });
    appA = createHttpApp({ config, runtime: runtimeA, store: storeA, authenticate: createAuthenticator(config, dbA), pool: poolA, aiEnabled: false });
    appB = createHttpApp({ config, runtime: runtimeB, store: storeB, authenticate: createAuthenticator(config, dbB), pool: poolB, aiEnabled: false });

    const me = await rpc(appA, 'me/get', undefined, null);
    expect(me.status).toBe(200);
    owner.userId = String(me.body.userId);

    const created = await rpc(appA, 'org/create', { name: 'Org GC Test', idempotencyKey: randomUUID() }, null);
    expect(created.status).toBe(200);
    org = { slug: String(created.body.slug), orgId: String(created.body.orgId) };
  }, 120_000);

  afterAll(async () => {
    await poolA?.end();
    await poolB?.end();
    await workerPool?.end();
    if (rootDir) await rm(rootDir, { recursive: true, force: true });
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('preserves concurrently committed org/<orgId>/<sha256> blobs across pods and routes when another handler rejects', async () => {
    const profileUpsert = await rpc(appA, 'sign/depositProfile/upsert', {
      bankCode: 'vcb',
      accountNumber: '0123456789',
      accountHolder: 'CONG TY ORG GC',
    });
    expect(profileUpsert.status).toBe(200);

    const env = await createSendableEnvelope('Concurrent Duplicate Hash', { memoToken: 'CK-ORPHAN1' });
    const sharedBytes = makeTaggedPng(`concurrent-dup-${randomUUID()}`);
    const sha = sha256Hex(sharedBytes);
    const key = fileKey(org.orgId, sha);

    // Simulate Pod A writing org/<orgId>/<sha256> first and Pod B committing the same bytes via POST /api/files
    // (purpose: document) before Pod A reaches public_record_attachment, forcing Pod A to reject with FILE_SOURCE_CONFLICT.
    let podBCommitted = false;
    const racingStoreA: BlobStore = {
      put: async (k, bytes, contentType) => {
        const gen = await storeA.put(k, bytes);
        if (!podBCommitted) {
          podBCommitted = true;
          const res = await uploadViaHttp(appB, sharedBytes, 'concurrent-doc.png', contentType || 'image/png', 'document');
          expect(res.status).toBe(200);
        }
        return gen;
      },
      get: (k, gen, max) => storeA.get(k, gen, max),
      delete: (k) => storeA.delete(k),
    };

    await expect(
      runSignAttachmentUpload(
        runtimeA,
        racingStoreA,
        { entitlements: async () => ['full'] },
        { token: env.token, fieldId: env.attachmentFieldId, filename: 'raced.png', bytes: sharedBytes },
        { ip: '198.51.100.10', userAgent: 'Vitest/PodA' },
      ),
    ).rejects.toMatchObject({ code: 'FILE_SOURCE_CONFLICT' });

    // Cross-route rejection on Pod B (/api/files with purpose 'social' for the same document bytes) must also preserve the blob.
    const socialReject = await uploadViaHttp(appB, sharedBytes, 'social-conflict.png', 'image/png', 'social');
    expect(socialReject.status).toBe(409);

    expect(await exists(key)).toBe(true);
    const readBack = await readVerified(storeB, { key, generation: `content:${sha}`, sha256: sha });
    expect(Buffer.from(readBack).equals(Buffer.from(sharedBytes))).toBe(true);

    // Even if the object is older than the GC grace window, sweepOrgOrphanBlobs verifies ludy_kernel.file and keeps it.
    const pastGrace = new Date(Date.now() - (ORG_ORPHAN_MAX_AGE_HOURS + 2) * 3_600_000);
    await utimes(join(rootDir, key), pastGrace, pastGrace);
    const sweepResult = await sweepOrgOrphanBlobs(storeB, workerDb, new Date(), silent);
    expect(sweepResult).not.toBeNull();
    expect(await exists(key)).toBe(true);

    // Sign deposit notice conflict against an existing document PNG also preserves the live blob.
    const submitRes = await appA.request('/api/sign/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: env.token,
        consentAccepted: true,
        fields: [{ fieldId: env.signatureFieldId, signaturePngBase64: Buffer.from(TINY_PNG_BYTES).toString('base64') }],
      }),
    });
    expect(submitRes.status).toBe(200);

    const depositBytes = makeTaggedPng(`deposit-live-${randomUUID()}`);
    const depositSha = sha256Hex(depositBytes);
    const depositKey = fileKey(org.orgId, depositSha);
    const docUpload = await uploadViaHttp(appB, depositBytes, 'invoice-copy.png', 'image/png', 'document');
    expect(docUpload.status).toBe(200);

    await expect(
      runSignDepositNotice(
        runtimeA,
        storeA,
        { entitlements: async () => ['full'] },
        { token: env.token, note: 'proof', filename: 'proof.png', bytes: depositBytes },
        { ip: '198.51.100.11', userAgent: 'Vitest/PodA' },
      ),
    ).rejects.toMatchObject({ code: 'FILE_SOURCE_CONFLICT' });
    expect(await exists(depositKey)).toBe(true);
  });

  it('protects unreferenced blobs within the grace window and sweeps stale orphans once unreferenced in Postgres', async () => {
    const env = await createSendableEnvelope('Orphan Sweep Lifecycle');
    const orphanBytes = makeTaggedPng(`true-orphan-${randomUUID()}`);
    const orphanSha = sha256Hex(orphanBytes);
    const orphanKey = fileKey(org.orgId, orphanSha);

    // Pod A writes the blob, then Pod B voids the envelope before Pod A records it -> Pod A returns not_found and leaves an unreferenced blob.
    const raceVoidStore: BlobStore = {
      put: async (k, bytes) => {
        const gen = await storeA.put(k, bytes);
        await runtimeB.execute('sign.envelope.void', { envelopeId: env.envelopeId, reason: 'voided mid-upload' }, { actor: asOwner(), orgId: org.orgId });
        return gen;
      },
      get: (k, gen, max) => storeA.get(k, gen, max),
      delete: (k) => storeA.delete(k),
    };

    const uploadOutcome = await runSignAttachmentUpload(
      runtimeA,
      raceVoidStore,
      { entitlements: async () => ['full'] },
      { token: env.token, fieldId: env.attachmentFieldId, filename: 'voided.png', bytes: orphanBytes },
      { ip: '198.51.100.12', userAgent: 'Vitest/PodA' },
    );
    expect(uploadOutcome).toEqual({ status: 'not_found' });
    expect(await exists(orphanKey)).toBe(true);

    // Within the grace window, sweepOrgOrphanBlobs must NOT delete the young unreferenced blob.
    await sweepOrgOrphanBlobs(storeB, workerDb, new Date(), silent);
    expect(await exists(orphanKey)).toBe(true);

    // Once aged past ORG_ORPHAN_MAX_AGE_HOURS with zero rows in ludy_kernel.file, sweepOrgOrphanBlobs removes it.
    const pastGrace = new Date(Date.now() - (ORG_ORPHAN_MAX_AGE_HOURS + 2) * 3_600_000);
    await utimes(join(rootDir, orphanKey), pastGrace, pastGrace);
    const swept = await sweepOrgOrphanBlobs(storeB, workerDb, new Date(), silent);
    expect(swept).not.toBeNull();
    expect(swept!.deleted).toBeGreaterThanOrEqual(1);
    expect(await exists(orphanKey)).toBe(false);
  });

  it('keeps an aged (>6h) unreferenced org/ orphan alive when re-uploaded right before sweepOrgOrphanBlobs runs prior to file ingest commit (#5009)', async () => {
    const agedBytes = makeTaggedPng(`aged-reupload-${randomUUID()}`);
    const agedSha = sha256Hex(agedBytes);
    const agedKey = fileKey(org.orgId, agedSha);

    const gen1 = await storeA.put(agedKey, agedBytes);
    const pastGrace = new Date(Date.now() - (ORG_ORPHAN_MAX_AGE_HOURS + 2) * 3_600_000);
    await utimes(join(rootDir, agedKey), pastGrace, pastGrace);

    // Re-upload the identical bytes (dedupe) right before sweepOrgOrphanBlobs runs and before kernel.file.ingest commits.
    const gen2 = await storeA.put(agedKey, agedBytes);
    expect(gen2).toBe(gen1);

    const duringReupload = await sweepOrgOrphanBlobs(storeB, workerDb, new Date(), silent);
    expect(duringReupload).not.toBeNull();
    expect(await exists(agedKey)).toBe(true);

    // Close the list -> delete TOCTOU window too: even if list() saw the old mtime and a re-upload refreshed mtime
    // right after list(), deleteIfUnmodifiedBefore skips deletion and leaves the blob readable for kernel.file.ingest.
    await utimes(join(rootDir, agedKey), pastGrace, pastGrace);
    const toctouStore: BlobStore = {
      put: (k, b) => storeB.put(k, b),
      get: (k, g, m) => storeB.get(k, g, m),
      delete: (k) => storeB.delete(k),
      deleteIfUnmodifiedBefore: (k, before) => storeB.deleteIfUnmodifiedBefore(k, before),
      list: async (prefix, after, limit) => {
        const listing = await storeB.list(prefix, after, limit);
        if (listing.blobs.some((b) => b.key === agedKey)) {
          await storeA.put(agedKey, agedBytes);
        }
        return listing;
      },
    };
    const racedSweep = await sweepOrgOrphanBlobs(toctouStore, workerDb, new Date(), silent);
    expect(racedSweep).toEqual({ deleted: 0, kept: expect.any(Number), more: false });
    expect(await exists(agedKey)).toBe(true);

    await runtimeA.execute(
      'kernel.file.ingest',
      {
        filename: 'reupload-survived.png',
        contentType: 'image/png',
        sizeBytes: agedBytes.byteLength,
        sha256: agedSha,
        storageKey: agedKey,
        generation: gen2,
        source: 'upload',
      },
      { actor: asOwner(), orgId: org.orgId },
    );

    const readBack = await readVerified(storeB, { key: agedKey, generation: gen2, sha256: agedSha });
    expect(Buffer.from(readBack).equals(Buffer.from(agedBytes))).toBe(true);
  });

  it('accepts non-canonical org/ S3 page-boundary cursors in storage_gc_cursor_set while rejecting non-org or control keys (#5009)', async () => {
    const folderMarker = `org/${org.orgId}/`;
    await sql`SELECT ludy_kernel.storage_gc_cursor_set('org/', ${folderMarker}::text)`.execute(workerDb);
    const { rows: stored } = await sql<{ c: string | null }>`SELECT ludy_kernel.storage_gc_cursor_get('org/') AS c`.execute(workerDb);
    expect(stored[0]?.c).toBe(folderMarker);

    await expect(sql`SELECT ludy_kernel.storage_gc_cursor_set('org/', 'inbound/x')`.execute(workerDb)).rejects.toThrow(/INVALID_CURSOR_KEY/);
    await expect(sql`SELECT ludy_kernel.storage_gc_cursor_set('org/', ${`org/${org.orgId}/\n`})`.execute(workerDb)).rejects.toThrow(/INVALID_CURSOR_KEY/);

    const listedAfter: Array<string | null> = [];
    const markerStore: BlobStore = {
      put: (k, b) => storeB.put(k, b),
      get: (k, g, m) => storeB.get(k, g, m),
      delete: (k) => storeB.delete(k),
      list: async (prefix, after, limit) => {
        listedAfter.push(after);
        return storeB.list(prefix, after, limit);
      },
    };
    const swept = await sweepOrgOrphanBlobs(markerStore, workerDb, new Date(), silent);
    expect(swept).not.toBeNull();
    expect(listedAfter[0]).toBe(folderMarker);
    const { rows: wrapped } = await sql<{ c: string | null }>`SELECT ludy_kernel.storage_gc_cursor_get('org/') AS c`.execute(workerDb);
    expect(wrapped[0]?.c ?? null).toBeNull();
  });
});
