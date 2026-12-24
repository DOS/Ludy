// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end PostgreSQL 17 + crove-extract + oRPC integration & strict author-only isolation tests
// for Wave 43-CA Step 1 (#12483): Per-Member Personal Remote Signing CA (ludy_sign.member_ca_connection).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createExtractApp } from '@ludy/extract';
import { createExtractClient, type ExtractClient } from '@ludy/extract-contract';
import { buildKernelCommands, kernelQueries } from '@ludy/kernel';
import type {
  SignCaConnectionRecord,
  SignCaSettingsResult,
  SignCaSigningRequestRecord,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  generateVaultKey,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import {
  setSignCaBrokerAvailable,
  setSignLiveCaEnabled,
  signAiCommands,
  signAiQueries,
  signCommands,
  signQueries,
} from '@ludy/mod-sign';
import { createAuthenticator } from '../src/auth.ts';
import { AVAILABLE_MODULES, loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import {
  runSignCaReconcileJob,
  runSignPdfInspectJob,
  runSignPdfSealJob,
} from '../src/sign-worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-sign-member-ca-12483-0123456789abcdef';
const ISSUER = 'ludy-auth';

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();

  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }

  async get(key: string) {
    const found = this.blobs.get(key);
    if (!found) throw new Error(`missing blob: ${key}`);
    return found;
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

function buildValidOnePagePdf(label: string): Uint8Array {
  const contentStream = `BT /F1 14 Tf 50 780 Td (${label}) Tj ET\n`;
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(contentStream, 'ascii')} >>\nstream\n${contentStream}endstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(out, 'ascii'));
    out += obj;
  }
  const xrefOffset = Buffer.byteLength(out, 'ascii');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) {
    out += `${String(off).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Uint8Array.from(Buffer.from(out, 'ascii'));
}

const suite = ADMIN ? describe : describe.skip;

suite('eSign Wave 43-CA Step 1: Per-member personal Remote Signing CA isolation & PAdES (#12483)', () => {
  const dbName = `ludy_test_sign_member_ca_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let workerPool: pg.Pool;
  let workerDb: Db;
  let runtime: Runtime;
  let workerRuntime: Runtime;
  let extract: ExtractClient;
  let app: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();
  const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);

  const owner: Account = { subject: randomUUID(), email: 'owner@member-ca.test', session: randomUUID(), userId: '' };
  const adminUser: Account = { subject: randomUUID(), email: 'admin@member-ca.test', session: randomUUID(), userId: '' };
  const memberA: Account = { subject: randomUUID(), email: 'member-a@member-ca.test', session: randomUUID(), userId: '' };
  const memberB: Account = { subject: randomUUID(), email: 'member-b@member-ca.test', session: randomUUID(), userId: '' };
  const viewer: Account = { subject: randomUUID(), email: 'viewer@member-ca.test', session: randomUUID(), userId: '' };
  let org = { slug: '', orgId: '' };
  let validPdfBytes: Uint8Array;

  async function tokenFor(who: Account) {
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
      .sign(new TextEncoder().encode(SECRET));
  }

  async function rpc<T>(path: string, who: Account, input: unknown, slug: string | null = org.slug) {
    const response = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await tokenFor(who)}`,
        'content-type': 'application/json',
        ...(slug ? { 'x-ludy-org': slug } : {}),
      },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const raw = (await response.json().catch(() => null)) as ({ json?: T } & Record<string, unknown>) | null;
    return { status: response.status, body: (raw && 'json' in raw ? raw.json : raw) as T };
  }

  async function createSealedEnvelope(creator: Account): Promise<string> {
    const form = new FormData();
    form.append('file', new File([Buffer.from(validPdfBytes)], 'labor-contract.pdf', { type: 'application/pdf' }));
    form.append('purpose', 'sign_document');
    const uploadRes = await app.request('/api/files', {
      method: 'POST',
      headers: { authorization: `Bearer ${await tokenFor(creator)}`, 'x-ludy-org': org.slug },
      body: form,
    });
    expect(uploadRes.status).toBe(200);
    const uploaded = (await uploadRes.json()) as { files: Array<{ fileId: string }> };
    const fileId = uploaded.files[0]!.fileId;

    const envRes = await rpc<{ envelopeId: string }>('sign/envelope/create', creator, {
      title: 'Hop dong lao dong ca nhan 12483',
      sourceFileId: fileId,
      routingMode: 'parallel',
      sourceKind: 'standalone',
      idempotencyKey: randomUUID(),
    });
    expect(envRes.status).toBe(200);
    const envelopeId = envRes.body.envelopeId;
    expect(envelopeId).toBeTruthy();

    const inspectResult = await runSignPdfInspectJob(
      { runtime: workerRuntime, workerDb, store, extract },
      { orgId: org.orgId, envelopeId },
    );
    expect(inspectResult.status).toBe('passed');

    const signerRes = await rpc<{ signerId: string }>('sign/signer/add', creator, {
      envelopeId,
      signerRole: 'signer',
      roleLabel: 'Nguoi lao dong',
      name: 'Nguyen Van A',
      deliveryMode: 'link',
      requireEmailOtp: false,
      idempotencyKey: randomUUID(),
    });
    expect(signerRes.status).toBe(200);

    const fieldRes = await rpc<{ fieldIds: string[] }>('sign/field/set', creator, {
      envelopeId,
      fields: [
        {
          signerId: signerRes.body.signerId,
          fieldType: 'signature',
          pageNumber: 1,
          xNorm: 0.55,
          yNorm: 0.72,
          wNorm: 0.28,
          hNorm: 0.08,
          required: true,
          proposedByAi: false,
        },
      ],
      idempotencyKey: randomUUID(),
    });
    expect(fieldRes.status).toBe(200);

    const sendRes = await rpc<{ links: Array<{ token: string }> }>('sign/envelope/send', creator, { envelopeId });
    expect(sendRes.status).toBe(200);

    const valid1x1Png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const submitRes = await app.request('/api/sign/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: sendRes.body.links[0]!.token,
        consentAccepted: true,
        signatureKind: 'type',
        signatureTypedText: 'Nguyen Van A',
        fields: [
          {
            fieldId: fieldRes.body.fieldIds[0]!,
            signaturePngBase64: valid1x1Png,
            valueText: 'Nguyen Van A',
          },
        ],
      }),
    });
    expect(submitRes.status).toBe(200);

    const sealResult = await runSignPdfSealJob(
      { runtime: workerRuntime, workerDb, store, extract },
      { orgId: org.orgId, envelopeId },
    );
    expect(sealResult.status).toBe('sealed');

    return envelopeId;
  }

  beforeAll(async () => {
    validPdfBytes = buildValidOnePagePdf('Hop dong ky so ca nhan Wave 43-CA 12483');

    const extractApp = createExtractApp();
    extract = createExtractClient({
      url: 'http://extract.internal',
      fetch: (async (input, init) => extractApp.request(input, init)) as typeof fetch,
    });

    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'member-ca-app-pw', ludy_worker: 'member-ca-worker-pw' });

    const login = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };

    pool = createPool({ connectionString: login('ludy_app', 'member-ca-app-pw'), max: 6 });
    db = createDb(pool);
    workerPool = createPool({ connectionString: login('ludy_worker', 'member-ca-worker-pw'), max: 4 });
    workerDb = createDb(workerPool);

    const kernelCmds = buildKernelCommands({ shippedModules: AVAILABLE_MODULES });
    const kernelQrys = kernelQueries({
      inboundDomain: null,
      apps: { shipped: AVAILABLE_MODULES, deployment: AVAILABLE_MODULES, entitlements: async () => AVAILABLE_MODULES },
    });

    runtime = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
    })
      .register({ commands: kernelCmds, queries: kernelQrys })
      .register({ commands: [...signCommands, ...signAiCommands], queries: [...signQueries, ...signAiQueries] });

    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS })
      .register({ commands: kernelCmds, queries: kernelQrys })
      .register({ commands: [...signCommands, ...signAiCommands], queries: [...signQueries, ...signAiQueries] });

    const config = loadConfig({
      DATABASE_URL: login('ludy_app', 'member-ca-app-pw'),
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });
    const authenticate = createAuthenticator(config, db);

    app = createHttpApp({
      config,
      pool,
      runtime,
      store,
      authenticate,
      aiEnabled: false,
      channels: {
        broker,
        sandbox: true,
      },
    });

    for (const who of [owner, adminUser, memberA, memberB, viewer]) {
      const meRes = await rpc<{ userId: string }>('me/get', who, undefined, null);
      expect(meRes.status).toBe(200);
      who.userId = meRes.body.userId;
    }

    const orgRes = await rpc<{ slug: string; orgId: string }>('org/create', owner, {
      name: 'Cong ty Ky So Ca Nhan 12483',
      idempotencyKey: randomUUID(),
    }, null);
    expect(orgRes.status).toBe(200);
    org = orgRes.body;

    const adminClient = new pg.Client({ connectionString: adminUrl });
    await adminClient.connect();
    try {
      await adminClient.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1::uuid, $2::uuid, 'admin'),
                ($1::uuid, $3::uuid, 'member'),
                ($1::uuid, $4::uuid, 'member'),
                ($1::uuid, $5::uuid, 'viewer')`,
        [org.orgId, adminUser.userId, memberA.userId, memberB.userId, viewer.userId],
      );
    } finally {
      await adminClient.end();
    }
  }, 120_000);

  afterEach(() => {
    setSignLiveCaEnabled(false);
    setSignCaBrokerAvailable(true);
  });

  afterAll(async () => {
    setSignLiveCaEnabled(false);
    setSignCaBrokerAvailable(false);
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces strict author-only isolation across member B, owner, admin, viewer, and completes personal Sandbox PAdES end-to-end', async () => {
    setSignLiveCaEnabled(false);
    setSignCaBrokerAvailable(true);

    // 1. #62 live CA gate rejects non-sandbox providers while disabled.
    const gatedLiveRes = await rpc<{ code?: string }>('sign/ca/member_save_connection', memberA, {
      provider: 'misa_wesign',
      label: 'MISA eSign ca nhan',
      certRef: 'misa-personal-1',
      status: 'active',
      credentials: {
        provider: 'misa_wesign',
        clientId: 'cid-personal',
        clientKey: 'ckey-personal',
        username: 'member-a',
        password: 'pw-personal',
      },
    });
    expect(gatedLiveRes.status).toBe(422);

    // 2. Viewer cannot save personal CA credentials.
    const viewerSave = await rpc('sign/ca/member_save_connection', viewer, {
      provider: 'sandbox',
      label: 'Viewer Sandbox',
      certRef: 'viewer-sandbox',
      status: 'active',
    });
    expect(viewerSave.status).toBe(403);

    // 3. Member A connects and tests their own personal Sandbox CA.
    const saveA = await rpc<SignCaConnectionRecord>('sign/ca/member_save_connection', memberA, {
      provider: 'sandbox',
      label: 'Chu ky so ca nhan A',
      certRef: 'member-a-sandbox',
      status: 'active',
    });
    expect(saveA.status).toBe(200);
    expect(saveA.body.provider).toBe('sandbox');
    expect(saveA.body.status).toBe('active');

    const testA = await rpc<SignCaConnectionRecord>('sign/ca/member_test_connection', memberA, {
      connectionId: saveA.body.id,
    });
    expect(testA.status).toBe(200);
    expect(testA.body.lastTestState).toBe('works');

    // 4. Member B, org admin, AND org owner see ZERO rows of Member A's personal CA!
    for (const outsider of [memberB, adminUser, owner]) {
      const listRes = await rpc<SignCaSettingsResult>('sign/ca/member_settings', outsider, {});
      expect(listRes.status).toBe(200);
      expect(listRes.body.connections).toEqual([]);

      const testAttempt = await rpc('sign/ca/member_test_connection', outsider, {
        connectionId: saveA.body.id,
      });
      expect(testAttempt.status).toBe(404);

      const disableAttempt = await rpc('sign/ca/member_disable_connection', outsider, {
        connectionId: saveA.body.id,
      });
      expect(disableAttempt.status).toBe(404);
    }

    // 5. Create a completed, sealed envelope and verify Member B, admin, and owner CANNOT initiate signing with Member A's personal CA.
    const envelopeId = await createSealedEnvelope(memberA);

    for (const outsider of [memberB, adminUser, owner]) {
      const stealAttempt = await rpc('sign/ca/initiate_request', outsider, {
        envelopeId,
        caScope: 'member',
        memberCaConnectionId: saveA.body.id,
        idempotencyKey: randomUUID(),
      });
      expect(stealAttempt.status).toBe(422);
    }

    // Member A cannot initiate org CA signing (still owner/admin only).
    const memberOrgAttempt = await rpc('sign/ca/initiate_request', memberA, {
      envelopeId,
      caScope: 'org',
      idempotencyKey: randomUUID(),
    });
    expect(memberOrgAttempt.status).toBe(403);

    // 6. Member A initiates personal Sandbox CA signing and worker completes PAdES embedding.
    const initA = await rpc<SignCaSigningRequestRecord>('sign/ca/initiate_request', memberA, {
      envelopeId,
      caScope: 'member',
      memberCaConnectionId: saveA.body.id,
      idempotencyKey: randomUUID(),
    });
    expect(initA.status).toBe(200);
    expect(initA.body.caScope).toBe('member');
    expect(initA.body.caConnectionId).toBeNull();
    expect(initA.body.memberCaConnectionId).toBe(saveA.body.id);
    expect(initA.body.status).toBe('pending');

    const jobResult = await runSignCaReconcileJob(
      { runtime: workerRuntime, workerDb, store, extract, broker },
      { orgId: org.orgId, requestId: initA.body.id },
    );
    expect(jobResult.status).toBe('signed');
    expect(jobResult.padesFileId).toBeTruthy();

    const listReq = await rpc<{ items: SignCaSigningRequestRecord[] }>('sign/ca/list_requests', memberA, {
      envelopeId,
    });
    expect(listReq.status).toBe(200);
    const completedReq = listReq.body.items.find((r) => r.id === initA.body.id);
    expect(completedReq?.status).toBe('signed');
    expect(completedReq?.padesFileId).toBe(jobResult.padesFileId);
    expect(completedReq?.caScope).toBe('member');
    expect(completedReq?.memberCaConnectionId).toBe(saveA.body.id);

    // Other members/admins reading envelope CA requests see redacted personal certRef/connectionId/session fields,
    // and the envelope event log never leaks personal certRef.
    for (const reader of [memberB, adminUser]) {
      const listReqByOther = await rpc<{ items: SignCaSigningRequestRecord[] }>('sign/ca/list_requests', reader, {
        envelopeId,
      });
      expect(listReqByOther.status).toBe(200);
      const redactedReq = listReqByOther.body.items.find((r) => r.id === initA.body.id);
      expect(redactedReq?.caScope).toBe('member');
      expect(redactedReq?.memberCaConnectionId).toBeNull();
      expect(redactedReq?.certRef).toBe('personal-ca');
      expect(redactedReq?.externalTxId).toBeNull();
      expect(redactedReq?.challengeCode).toBeNull();

      const eventsRes = await rpc<{
        envelopeId: string;
        events: Array<{ eventType: string; payload: Record<string, unknown> }>;
      }>('sign/envelope/events', reader, { envelopeId });
      expect(eventsRes.status).toBe(200);
      const caReqEvent = eventsRes.body.events.find((e) => e.eventType === 'ca_requested');
      expect(caReqEvent?.payload.certRef).toBe('personal-ca');
      const caDoneEvent = eventsRes.body.events.find((e) => e.eventType === 'ca_completed');
      expect(caDoneEvent?.payload.caScope).toBe('member');
      expect(caDoneEvent?.payload.externalTxId).toBeUndefined();
      expect(JSON.stringify(eventsRes.body.events)).not.toContain('member-a-sandbox');
    }

    // 7. Member A can disable their own personal CA connection (wiping ciphertext).
    const disableA = await rpc<SignCaConnectionRecord>('sign/ca/member_disable_connection', memberA, {
      connectionId: saveA.body.id,
    });
    expect(disableA.status).toBe(200);
    expect(disableA.body.status).toBe('disabled');

    // 8. Removing a member from the org immediately wipes their personal CA ciphertext even if they later rejoin.
    const reEnableA = await rpc<SignCaConnectionRecord>('sign/ca/member_save_connection', memberA, {
      provider: 'sandbox',
      label: 'Chu ky so ca nhan A truoc khi roi org',
      certRef: 'member-a-before-leave',
      status: 'active',
    });
    expect(reEnableA.status).toBe(200);
    expect(reEnableA.body.status).toBe('active');

    const adminClient = new pg.Client({ connectionString: adminUrl });
    await adminClient.connect();
    try {
      await adminClient.query(
        `DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1::uuid AND user_id = $2::uuid`,
        [org.orgId, memberA.userId],
      );
      const wipedRow = await adminClient.query<{ status: string; key_id: string; secret_envelope: string }>(
        `SELECT status, key_id, secret_envelope FROM ludy_sign.member_ca_connection WHERE org_id = $1::uuid AND id = $2::uuid`,
        [org.orgId, reEnableA.body.id],
      );
      expect(wipedRow.rows[0]).toEqual({
        status: 'disabled',
        key_id: 'disabled',
        secret_envelope: 'disabled',
      });
      // Rejoin memberA and confirm old personal CA remains disabled until reconfigured.
      await adminClient.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'member')`,
        [org.orgId, memberA.userId],
      );
    } finally {
      await adminClient.end();
    }

    const afterRejoin = await rpc<SignCaSettingsResult>('sign/ca/member_settings', memberA, {});
    expect(afterRejoin.status).toBe(200);
    expect(afterRejoin.body.connections.find((c) => c.id === reEnableA.body.id)?.status).toBe('disabled');
  }, 120_000);

  it('enforces XOR constraint on ca_signing_request, worker-only secret boundary, and #62 live CA unlock', async () => {
    setSignLiveCaEnabled(true);
    setSignCaBrokerAvailable(true);

    // 1. Live CA unlocks when #62 is enabled and seals credentials at RPC edge.
    const saveLive = await rpc<SignCaConnectionRecord>('sign/ca/member_save_connection', memberB, {
      provider: 'vnpt_smartca',
      label: 'VNPT SmartCA ca nhan B',
      certRef: 'vnpt-member-b',
      status: 'active',
      credentials: {
        provider: 'vnpt_smartca',
        spId: 'sp-member-b',
        spPassword: 'secret-member-b-password',
        userId: '079090001234',
      },
    });
    expect(saveLive.status).toBe(200);

    // 2. ludy_app CANNOT call worker-only member_ca_connection_secret_get.
    await expect(
      runtime.query(
        'sign.ca.member.secret',
        { connectionId: saveLive.body.id },
        { actor: { type: 'system', component: 'api' }, orgId: org.orgId },
      ),
    ).rejects.toThrow();

    // 3. ludy_worker CAN open the sealed secret with matching sign_member_ca AAD.
    const sealed = await workerRuntime.query<{
      id: string;
      provider: string;
      certRef: string;
      keyId: string;
      secretEnvelope: string;
    }>(
      'sign.ca.member.secret',
      { connectionId: saveLive.body.id },
      { actor: { type: 'system', component: 'sign.worker' }, orgId: org.orgId },
    );
    expect(sealed.id).toBe(saveLive.body.id);
    const opened = JSON.parse(
      broker.open(
        { keyId: sealed.keyId, envelope: Buffer.from(sealed.secretEnvelope, 'base64') },
        { orgId: org.orgId, provider: `sign_member_ca:${sealed.provider}`, externalAccountId: sealed.id },
      ),
    ) as { spId: string; spPassword: string };
    expect(opened.spId).toBe('sp-member-b');
    expect(opened.spPassword).toBe('secret-member-b-password');

    // 4. XOR constraint on ludy_sign.ca_signing_request rejects both NULL and both NOT NULL.
    const envelopeId = await createSealedEnvelope(owner);
    const orgCaSave = await rpc<SignCaConnectionRecord>('sign/ca/save_connection', owner, {
      provider: 'sandbox',
      label: 'Org Sandbox CA',
      certRef: 'org-sandbox',
      status: 'active',
    });
    expect(orgCaSave.status).toBe(200);

    const adminClient = new pg.Client({ connectionString: adminUrl });
    await adminClient.connect();
    try {
      // Both NULL -> rejected by ca_signing_request_connection_xor_ck
      await expect(
        adminClient.query(
          `INSERT INTO ludy_sign.ca_signing_request (
             org_id, envelope_id, ca_connection_id, member_ca_connection_id,
             provider, idempotency_key, digest_sha256, status, retry_safety
           ) VALUES ($1::uuid, $2::uuid, NULL, NULL, 'sandbox', $3::uuid, $4, 'pending', 'reconcile_only')`,
          [org.orgId, envelopeId, randomUUID(), '0'.repeat(64)],
        ),
      ).rejects.toThrow(/ca_signing_request_connection_xor_ck/);

      // Both NOT NULL -> rejected by ca_signing_request_connection_xor_ck
      await expect(
        adminClient.query(
          `INSERT INTO ludy_sign.ca_signing_request (
             org_id, envelope_id, ca_connection_id, member_ca_connection_id,
             provider, idempotency_key, digest_sha256, status, retry_safety
           ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'sandbox', $5::uuid, $6, 'pending', 'reconcile_only')`,
          [org.orgId, envelopeId, orgCaSave.body.id, saveLive.body.id, randomUUID(), '0'.repeat(64)],
        ),
      ).rejects.toThrow(/ca_signing_request_connection_xor_ck/);
    } finally {
      await adminClient.end();
    }
  }, 120_000);
});
