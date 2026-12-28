// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL 17 security invariants for Wave 43-CA Step 1 (#12483):
//   - Strict author-only isolation on ludy_sign.member_ca_connection (member B, org owner, org admin see 0 rows
//     and cannot test, disable, read secrets, or initiate personal CA signing with Member A's credentials)
//   - Worker-only secret boundary on ludy_sign.member_ca_connection_secret_get (ludy_app rejected, ludy_worker allowed)
//   - XOR constraint on ludy_sign.ca_signing_request ((ca_connection_id IS NOT NULL) <> (member_ca_connection_id IS NOT NULL))
//   - Immediate ciphertext wipe on member removal (and stays disabled on rejoin) AND on member -> viewer demotion
//   - #62 SIGN_LIVE_CA_ENABLED legal gate rejects non-sandbox providers while disabled
//   - Redaction of personal CA identifiers in list_requests and signing_event for non-author readers
//   - Meeting-minutes action boundary: non-creator meeting reader cannot initiate personal CA signing (403)
//   - Master-key rotation via credential-reseal.ts (#12565): worker-only reseal definer privileges,
//     sign-off waiting counts, CAS guard, owner_left/disabled exclusion, and worker decryption after rotation
import { createHash, randomUUID } from 'node:crypto';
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
import { createAuthenticator } from '../../src/auth.ts';
import { AVAILABLE_MODULES, loadConfig } from '../../src/config.ts';
import { resealCredentials } from '../../src/credential-reseal.ts';
import { createHttpApp } from '../../src/http.ts';
import { createSessionStatusSource } from '../../src/sessions.ts';
import {
  runSignCaReconcileJob,
  runSignPdfInspectJob,
  runSignPdfSealJob,
} from '../../src/sign-worker.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-sign-member-ca-inv-12483-0123456789abcdef';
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

suite('eSign Wave 43-CA Step 1 security invariants (#12483)', () => {
  const dbName = `ludy_test_inv_member_ca_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  const primaryKey = parseVaultKey(generateVaultKey());
  const broker = new CredentialVault([primaryKey]);

  const owner: Account = { subject: randomUUID(), email: 'owner@member-ca-inv.test', session: randomUUID(), userId: '' };
  const adminUser: Account = { subject: randomUUID(), email: 'admin@member-ca-inv.test', session: randomUUID(), userId: '' };
  const memberA: Account = { subject: randomUUID(), email: 'member-a@member-ca-inv.test', session: randomUUID(), userId: '' };
  const memberB: Account = { subject: randomUUID(), email: 'member-b@member-ca-inv.test', session: randomUUID(), userId: '' };
  const viewer: Account = { subject: randomUUID(), email: 'viewer@member-ca-inv.test', session: randomUUID(), userId: '' };
  let org = { slug: '', orgId: '' };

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
    const pdfBytes = buildValidOnePagePdf(`Security Invariant Wave 43-CA 12483 ${randomUUID()}`);
    const form = new FormData();
    form.append('file', new File([Buffer.from(pdfBytes)], 'invariant-contract.pdf', { type: 'application/pdf' }));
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
      title: 'Hop dong invariant 12483',
      sourceFileId: fileId,
      routingMode: 'parallel',
      sourceKind: 'standalone',
      idempotencyKey: randomUUID(),
    });
    expect(envRes.status).toBe(200);
    const envelopeId = envRes.body.envelopeId;

    const inspectResult = await runSignPdfInspectJob(
      { runtime: workerRuntime, workerDb, store, extract },
      { orgId: org.orgId, envelopeId },
    );
    expect(inspectResult.status).toBe('passed');

    const signerRes = await rpc<{ signerId: string }>('sign/signer/add', creator, {
      envelopeId,
      signerRole: 'signer',
      roleLabel: 'Ben ky',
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
    await setRolePasswords(adminUrl, { ludy_app: 'inv-mca-app-pw', ludy_worker: 'inv-mca-worker-pw' });

    const login = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };

    pool = createPool({ connectionString: login('ludy_app', 'inv-mca-app-pw'), max: 6 });
    db = createDb(pool);
    workerPool = createPool({ connectionString: login('ludy_worker', 'inv-mca-worker-pw'), max: 4 });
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
      DATABASE_URL: login('ludy_app', 'inv-mca-app-pw'),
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
      name: 'Cong ty Invariant CA 12483',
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

  it('enforces cross-member/owner/admin isolation, event redaction, meeting-minutes action boundary, and wipe on remove & viewer demotion', async () => {
    setSignLiveCaEnabled(false);
    setSignCaBrokerAvailable(true);

    // 1. #62 legal gate rejects live CA while disabled; viewer cannot save personal CA.
    const gatedLiveRes = await rpc('sign/ca/member_save_connection', memberA, {
      provider: 'misa_wesign',
      label: 'MISA personal',
      certRef: 'misa-personal-1',
      status: 'active',
      credentials: {
        provider: 'misa_wesign',
        clientId: 'cid',
        clientKey: 'ckey',
        username: 'member-a',
        password: 'pw',
      },
    });
    expect(gatedLiveRes.status).toBe(422);

    const viewerSave = await rpc('sign/ca/member_save_connection', viewer, {
      provider: 'sandbox',
      label: 'Viewer Sandbox',
      certRef: 'viewer-sandbox',
      status: 'active',
    });
    expect(viewerSave.status).toBe(403);

    // 2. Member A links personal Sandbox CA; Member B, admin, and owner see 0 rows & cannot touch it.
    const saveA = await rpc<SignCaConnectionRecord>('sign/ca/member_save_connection', memberA, {
      provider: 'sandbox',
      label: 'Member A Personal CA',
      certRef: 'member-a-secret-alias',
      status: 'active',
    });
    expect(saveA.status).toBe(200);

    for (const outsider of [memberB, adminUser, owner]) {
      const listRes = await rpc<SignCaSettingsResult>('sign/ca/member_settings', outsider, {});
      expect(listRes.status).toBe(200);
      expect(listRes.body.connections).toEqual([]);

      expect((await rpc('sign/ca/member_test_connection', outsider, { connectionId: saveA.body.id })).status).toBe(404);
      expect((await rpc('sign/ca/member_disable_connection', outsider, { connectionId: saveA.body.id })).status).toBe(404);
    }

    // 3. Cross-member steal initiation is blocked; member org-CA initiation is blocked; redaction holds in list_requests + events.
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

    const memberOrgAttempt = await rpc('sign/ca/initiate_request', memberA, {
      envelopeId,
      caScope: 'org',
      idempotencyKey: randomUUID(),
    });
    expect(memberOrgAttempt.status).toBe(403);

    const initA = await rpc<SignCaSigningRequestRecord>('sign/ca/initiate_request', memberA, {
      envelopeId,
      caScope: 'member',
      memberCaConnectionId: saveA.body.id,
      idempotencyKey: randomUUID(),
    });
    expect(initA.status).toBe(200);

    const jobResult = await runSignCaReconcileJob(
      { runtime: workerRuntime, workerDb, store, extract, broker },
      { orgId: org.orgId, requestId: initA.body.id },
    );
    expect(jobResult.status).toBe('signed');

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
      expect(JSON.stringify(eventsRes.body.events)).not.toContain('member-a-secret-alias');
      const caDoneEvent = eventsRes.body.events.find((e) => e.eventType === 'ca_completed');
      expect(caDoneEvent?.payload.externalTxId).toBeUndefined();
    }

    // 4. Meeting-minutes action boundary: non-creator meeting reader (memberB) gets 403 on personal CA initiation.
    const saveB = await rpc<SignCaConnectionRecord>('sign/ca/member_save_connection', memberB, {
      provider: 'sandbox',
      label: 'Member B Personal CA',
      certRef: 'member-b-sandbox',
      status: 'active',
    });
    expect(saveB.status).toBe(200);

    const mtgEnvId = randomUUID();
    const adminClient = new pg.Client({ connectionString: adminUrl });
    await adminClient.connect();
    try {
      // Seed a completed sealed meeting_minutes envelope readable by memberB (retained_reader_ids),
      // created by owner (so memberB is a non-creator reader and must get 403 from assertCanActOnMeetingMinutesEnvelope).
      // INSERT (rather than UPDATE) satisfies ludy_sign.envelope_minutes_revision()'s immutability trigger.
      await adminClient.query(
        `INSERT INTO ludy_sign.envelope (
           org_id, id, title, routing_mode, status, source_kind, source_id,
           source_file_id, source_storage_key, source_generation, source_sha256,
           inspect_status, page_count, page_dimensions_json,
           sealed_file_id, sealed_storage_key, sealed_generation, sealed_sha256, seal_status,
           sent_at, completed_at, created_by, retained_org_visible, retained_reader_ids
         )
         SELECT
           org_id, $3::uuid, 'Meeting Minutes Sealed Envelope', routing_mode, 'completed', 'meeting_minutes', $4::uuid,
           source_file_id, source_storage_key, source_generation, source_sha256,
           inspect_status, page_count, page_dimensions_json,
           sealed_file_id, sealed_storage_key, sealed_generation, sealed_sha256, seal_status,
           sent_at, completed_at, $5::uuid, false, ARRAY[$6::uuid]
         FROM ludy_sign.envelope
         WHERE org_id = $1::uuid AND id = $2::uuid`,
        [org.orgId, envelopeId, mtgEnvId, randomUUID(), owner.userId, memberB.userId],
      );
    } finally {
      await adminClient.end();
    }

    const nonCreatorMtgAttempt = await rpc('sign/ca/initiate_request', memberB, {
      envelopeId: mtgEnvId,
      caScope: 'member',
      memberCaConnectionId: saveB.body.id,
      idempotencyKey: randomUUID(),
    });
    expect(nonCreatorMtgAttempt.status).toBe(403);

    // 5. Demoting member -> viewer immediately wipes secret_envelope & sets status = 'disabled'.
    const demoteClient = new pg.Client({ connectionString: adminUrl });
    await demoteClient.connect();
    try {
      await demoteClient.query(
        `UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1::uuid AND user_id = $2::uuid`,
        [org.orgId, memberB.userId],
      );
      const demotedRow = await demoteClient.query<{ status: string; key_id: string; secret_envelope: string }>(
        `SELECT status, key_id, secret_envelope FROM ludy_sign.member_ca_connection WHERE org_id = $1::uuid AND id = $2::uuid`,
        [org.orgId, saveB.body.id],
      );
      expect(demotedRow.rows[0]).toEqual({
        status: 'disabled',
        key_id: 'disabled',
        secret_envelope: 'disabled',
      });
      // Restore memberB role to member for subsequent test.
      await demoteClient.query(
        `UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1::uuid AND user_id = $2::uuid`,
        [org.orgId, memberB.userId],
      );
    } finally {
      await demoteClient.end();
    }

    // 6. Removing memberA immediately wipes ciphertext and remains disabled after rejoin.
    const removeClient = new pg.Client({ connectionString: adminUrl });
    await removeClient.connect();
    try {
      await removeClient.query(
        `DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1::uuid AND user_id = $2::uuid`,
        [org.orgId, memberA.userId],
      );
      const wipedRow = await removeClient.query<{ status: string; key_id: string; secret_envelope: string }>(
        `SELECT status, key_id, secret_envelope FROM ludy_sign.member_ca_connection WHERE org_id = $1::uuid AND id = $2::uuid`,
        [org.orgId, saveA.body.id],
      );
      expect(wipedRow.rows[0]).toEqual({
        status: 'disabled',
        key_id: 'disabled',
        secret_envelope: 'disabled',
      });
      await removeClient.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'member')`,
        [org.orgId, memberA.userId],
      );
    } finally {
      await removeClient.end();
    }

    const afterRejoin = await rpc<SignCaSettingsResult>('sign/ca/member_settings', memberA, {});
    expect(afterRejoin.status).toBe(200);
    expect(afterRejoin.body.connections.find((c) => c.id === saveA.body.id)?.status).toBe('disabled');
  }, 120_000);

  it('enforces worker-only secret boundary and XOR constraint on ca_signing_request', async () => {
    setSignLiveCaEnabled(true);
    setSignCaBrokerAvailable(true);

    const saveLive = await rpc<SignCaConnectionRecord>('sign/ca/member_save_connection', memberB, {
      provider: 'vnpt_smartca',
      label: 'VNPT SmartCA Member B',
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

    // ludy_app CANNOT call worker-only member_ca_connection_secret_get.
    await expect(
      runtime.query(
        'sign.ca.member.secret',
        { connectionId: saveLive.body.id },
        { actor: { type: 'system', component: 'api' }, orgId: org.orgId },
      ),
    ).rejects.toThrow();

    // ludy_worker CAN open the sealed secret with matching sign_member_ca AAD.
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
    const opened = JSON.parse(
      broker.open(
        { keyId: sealed.keyId, envelope: Buffer.from(sealed.secretEnvelope, 'base64') },
        { orgId: org.orgId, provider: `sign_member_ca:${sealed.provider}`, externalAccountId: sealed.id },
      ),
    ) as { spId: string; spPassword: string };
    expect(opened.spId).toBe('sp-member-b');
    expect(opened.spPassword).toBe('secret-member-b-password');

    // XOR constraint rejects both NULL and both NOT NULL.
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
      await expect(
        adminClient.query(
          `INSERT INTO ludy_sign.ca_signing_request (
             org_id, envelope_id, ca_connection_id, member_ca_connection_id,
             provider, idempotency_key, digest_sha256, status, retry_safety
           ) VALUES ($1::uuid, $2::uuid, NULL, NULL, 'sandbox', $3::uuid, $4, 'pending', 'reconcile_only')`,
          [org.orgId, envelopeId, randomUUID(), '0'.repeat(64)],
        ),
      ).rejects.toThrow(/ca_signing_request_connection_xor_ck/);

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

  it('reseals org and member CA envelopes on master-key rotation with worker-only definers and CAS guards (#12565)', async () => {
    setSignLiveCaEnabled(true);
    setSignCaBrokerAvailable(true);

    const resealFns = [
      'ludy_sign.ca_connection_reseal_due(text, text[], integer, timestamp with time zone, uuid)',
      'ludy_sign.ca_connection_key_counts()',
      'ludy_sign.ca_connection_reseal_get(uuid, uuid)',
      'ludy_sign.ca_connection_reseal(uuid, uuid, text, text, text, text)',
      'ludy_sign.member_ca_connection_reseal_due(text, text[], integer, timestamp with time zone, uuid)',
      'ludy_sign.member_ca_connection_key_counts()',
      'ludy_sign.member_ca_connection_reseal_get(uuid, uuid)',
      'ludy_sign.member_ca_connection_reseal(uuid, uuid, text, text, text, text)',
    ];

    const adminClient = new pg.Client({ connectionString: adminUrl });
    await adminClient.connect();
    try {
      // 1. Only ludy_worker has EXECUTE on all 8 reseal definers.
      const { rows: privs } = await adminClient.query<{ fn: string; role: string }>(
        `SELECT f AS fn, r AS role
         FROM unnest($1::text[]) f,
              unnest(ARRAY['ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant', 'ludy_auth_reader', 'public']) r
         WHERE has_function_privilege(r, f::regprocedure, 'EXECUTE')`,
        [resealFns],
      );
      expect(privs.map((p) => `${p.fn} ${p.role}`).sort()).toEqual(resealFns.map((f) => `${f} ludy_worker`).sort());

      await expect(pool.query('SELECT * FROM ludy_sign.ca_connection_key_counts()')).rejects.toMatchObject({ code: '42501' });
      await expect(pool.query('SELECT * FROM ludy_sign.member_ca_connection_key_counts()')).rejects.toMatchObject({ code: '42501' });
      await expect(
        pool.query('SELECT * FROM ludy_sign.ca_connection_reseal_due($1, NULL, 10, NULL, NULL)', [primaryKey.id]),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        pool.query('SELECT * FROM ludy_sign.member_ca_connection_reseal_due($1, NULL, 10, NULL, NULL)', [primaryKey.id]),
      ).rejects.toMatchObject({ code: '42501' });

      // 1b. ludy_worker inside an active org/system context is rejected (CA_RESEAL_NO_CONTEXT_ALLOWED).
      const ctxClient = await workerPool.connect();
      try {
        await ctxClient.query('BEGIN');
        await ctxClient.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [org.orgId]);
        await ctxClient.query('SAVEPOINT sp_ctx_check');
        await expect(ctxClient.query('SELECT * FROM ludy_sign.ca_connection_key_counts()')).rejects.toThrow(
          /CA_RESEAL_NO_CONTEXT_ALLOWED/,
        );
        await ctxClient.query('ROLLBACK TO SAVEPOINT sp_ctx_check');
        await expect(
          ctxClient.query('SELECT * FROM ludy_sign.member_ca_connection_reseal_due($1, NULL, 10, NULL, NULL)', [primaryKey.id]),
        ).rejects.toThrow(/CA_RESEAL_NO_CONTEXT_ALLOWED/);
      } finally {
        await ctxClient.query('ROLLBACK').catch(() => undefined);
        ctxClient.release();
      }

      // Measure any pre-existing live CA connections under primaryKey so assertions stay order-independent.
      const nextKey = parseVaultKey(generateVaultKey());
      const rotatedBroker = new CredentialVault([nextKey, primaryKey]);
      const nextOnlyBroker = new CredentialVault([nextKey]);

      const kernelCmds = buildKernelCommands({ shippedModules: AVAILABLE_MODULES });
      const kernelQrys = kernelQueries({
        inboundDomain: null,
        apps: { shipped: AVAILABLE_MODULES, deployment: AVAILABLE_MODULES, entitlements: async () => AVAILABLE_MODULES },
      });
      const runtimeWithoutSign = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
        commands: kernelCmds,
        queries: kernelQrys,
      });

      const baselineOutcome = await resealCredentials({
        runtime: runtimeWithoutSign,
        broker: rotatedBroker,
        workerDb,
      });
      const expectedPending = baselineOutcome.leftWaiting + 2;

      // 2. Seed an active live org CA (with recorded test state) and an active live member CA sealed under primaryKey.
      const orgCaSave = await rpc<SignCaConnectionRecord>('sign/ca/save_connection', owner, {
        provider: 'vnpt_smartca',
        label: 'Org VNPT CA Reseal Test',
        certRef: 'org-vnpt-reseal',
        status: 'active',
        credentials: {
          provider: 'vnpt_smartca',
          spId: 'org-sp-reseal',
          spPassword: 'org-sp-secret-password',
          userId: '0109998887',
        },
      });
      expect(orgCaSave.status).toBe(200);

      const memberCaSave = await rpc<SignCaConnectionRecord>('sign/ca/member_save_connection', memberA, {
        provider: 'misa_wesign',
        label: 'Member A MISA Reseal Test',
        certRef: 'member-a-misa-reseal',
        status: 'active',
        credentials: {
          provider: 'misa_wesign',
          clientId: 'member-a-cid',
          clientKey: 'member-a-ckey',
          username: 'member-a-user',
          password: 'member-a-password',
        },
      });
      expect(memberCaSave.status).toBe(200);

      const recordedAt = '2026-12-20T08:00:00.000Z';
      await adminClient.query(
        `UPDATE ludy_sign.ca_connection
         SET last_test_state = 'works', last_tested_at = $3::timestamptz
         WHERE org_id = $1::uuid AND id = $2::uuid`,
        [org.orgId, orgCaSave.body.id, recordedAt],
      );

      // 3. Rotate to nextKey: with sign disabled, active envelopes are reported as leftWaiting (never resealed).
      const waitingOutcome = await resealCredentials({
        runtime: runtimeWithoutSign,
        broker: rotatedBroker,
        workerDb,
      });
      expect(waitingOutcome.skipped).toBe(false);
      expect(waitingOutcome.resealed).toBe(0);
      expect(waitingOutcome.leftActive).toBe(0);
      expect(waitingOutcome.leftWaiting).toBe(expectedPending);

      // 4. With nextOnlyBroker (previous key missing), unopenable reports primaryKey without leaking secrets,
      // and with sign installed the due scan filters out unopenable keys instead of starving later pages.
      const unopenableOff = await resealCredentials({
        runtime: runtimeWithoutSign,
        broker: nextOnlyBroker,
        workerDb,
      });
      expect(unopenableOff.unopenable).toEqual([{ keyId: primaryKey.id, active: 0, waiting: expectedPending }]);

      const unopenableOn = await resealCredentials({
        runtime: workerRuntime,
        broker: nextOnlyBroker,
        workerDb,
      });
      expect(unopenableOn.resealed).toBe(0);
      expect(unopenableOn.failed).toBe(0);
      expect(unopenableOn.unopenable).toEqual([{ keyId: primaryKey.id, active: expectedPending, waiting: 0 }]);

      // 5. With sign installed and rotatedBroker, all active live CA connections reseal cleanly to nextKey.
      const rotatedOutcome = await resealCredentials({
        runtime: workerRuntime,
        broker: rotatedBroker,
        workerDb,
      });
      expect(rotatedOutcome.skipped).toBe(false);
      expect(rotatedOutcome.resealed).toBe(expectedPending);
      expect(rotatedOutcome.failed).toBe(0);
      expect(rotatedOutcome.leftActive).toBe(0);
      expect(rotatedOutcome.leftWaiting).toBe(0);
      expect(rotatedOutcome.leftInactive).toBe(0);
      expect(rotatedOutcome.unopenable).toEqual([]);

      // Org CA test state metadata stays untouched across rotation.
      const orgCaRow = await adminClient.query<{
        key_id: string;
        secret_envelope: string;
        last_test_state: string | null;
        last_tested_at: Date | null;
      }>(
        `SELECT key_id, secret_envelope, last_test_state, last_tested_at
         FROM ludy_sign.ca_connection WHERE org_id = $1::uuid AND id = $2::uuid`,
        [org.orgId, orgCaSave.body.id],
      );
      expect(orgCaRow.rows[0]?.key_id).toBe(nextKey.id);
      expect(orgCaRow.rows[0]?.last_test_state).toBe('works');
      expect(orgCaRow.rows[0]?.last_tested_at?.toISOString()).toBe(recordedAt);

      const memberCaRow = await adminClient.query<{ key_id: string; secret_envelope: string }>(
        `SELECT key_id, secret_envelope
         FROM ludy_sign.member_ca_connection WHERE org_id = $1::uuid AND id = $2::uuid`,
        [org.orgId, memberCaSave.body.id],
      );
      expect(memberCaRow.rows[0]?.key_id).toBe(nextKey.id);

      // 6. After retiring primaryKey, worker decryption via sign.ca.connection.secret and sign.ca.member.secret succeeds.
      const sealedOrg = await workerRuntime.query<{
        id: string;
        provider: string;
        keyId: string;
        secretEnvelope: string;
      }>(
        'sign.ca.connection.secret',
        { connectionId: orgCaSave.body.id },
        { actor: { type: 'system', component: 'sign.worker' }, orgId: org.orgId },
      );
      expect(sealedOrg.keyId).toBe(nextKey.id);
      const openedOrg = JSON.parse(
        nextOnlyBroker.open(
          { keyId: sealedOrg.keyId, envelope: Buffer.from(sealedOrg.secretEnvelope, 'base64') },
          { orgId: org.orgId, provider: `sign_ca:${sealedOrg.provider}`, externalAccountId: sealedOrg.id },
        ),
      ) as { spId: string; spPassword: string; userId: string };
      expect(openedOrg).toEqual({
        spId: 'org-sp-reseal',
        spPassword: 'org-sp-secret-password',
        userId: '0109998887',
      });

      const sealedMember = await workerRuntime.query<{
        id: string;
        provider: string;
        keyId: string;
        secretEnvelope: string;
      }>(
        'sign.ca.member.secret',
        { connectionId: memberCaSave.body.id },
        { actor: { type: 'system', component: 'sign.worker' }, orgId: org.orgId },
      );
      expect(sealedMember.keyId).toBe(nextKey.id);
      const openedMember = JSON.parse(
        nextOnlyBroker.open(
          { keyId: sealedMember.keyId, envelope: Buffer.from(sealedMember.secretEnvelope, 'base64') },
          { orgId: org.orgId, provider: `sign_member_ca:${sealedMember.provider}`, externalAccountId: sealedMember.id },
        ),
      ) as { clientId: string; clientKey: string; username: string; password: string };
      expect(openedMember).toEqual({
        clientId: 'member-a-cid',
        clientKey: 'member-a-ckey',
        username: 'member-a-user',
        password: 'member-a-password',
      });

      // 7. CAS guard rejects wrong from_key_id, stale sha256, same key_id, and disabled sentinels.
      const orgEnv = orgCaRow.rows[0]!.secret_envelope;
      const orgEnvSha = createHash('sha256').update(orgEnv, 'utf8').digest('hex');
      const memberEnv = memberCaRow.rows[0]!.secret_envelope;
      const memberEnvSha = createHash('sha256').update(memberEnv, 'utf8').digest('hex');
      const thirdKey = parseVaultKey(generateVaultKey());

      for (const [fromKey, fromSha, toKey, toEnv] of [
        [primaryKey.id, orgEnvSha, thirdKey.id, 'bmV3'],
        [nextKey.id, '0'.repeat(64), thirdKey.id, 'bmV3'],
        [nextKey.id, orgEnvSha, nextKey.id, 'bmV3'],
        [nextKey.id, orgEnvSha, 'disabled', 'bmV3'],
        [nextKey.id, orgEnvSha, thirdKey.id, 'disabled'],
      ] as const) {
        const orgRes = await workerPool.query<{ ok: boolean }>(
          'SELECT ludy_sign.ca_connection_reseal($1::uuid, $2::uuid, $3::text, $4::text, $5::text, $6::text) AS ok',
          [org.orgId, orgCaSave.body.id, fromKey, fromSha, toKey, toEnv],
        );
        expect(orgRes.rows[0]?.ok).toBe(false);
      }

      for (const [fromKey, fromSha, toKey, toEnv] of [
        [primaryKey.id, memberEnvSha, thirdKey.id, 'bmV3'],
        [nextKey.id, '0'.repeat(64), thirdKey.id, 'bmV3'],
        [nextKey.id, memberEnvSha, nextKey.id, 'bmV3'],
        [nextKey.id, memberEnvSha, 'disabled', 'bmV3'],
        [nextKey.id, memberEnvSha, thirdKey.id, 'disabled'],
      ] as const) {
        const memberRes = await workerPool.query<{ ok: boolean }>(
          'SELECT ludy_sign.member_ca_connection_reseal($1::uuid, $2::uuid, $3::text, $4::text, $5::text, $6::text) AS ok',
          [org.orgId, memberCaSave.body.id, fromKey, fromSha, toKey, toEnv],
        );
        expect(memberRes.rows[0]?.ok).toBe(false);
      }

      // Cross-org mismatch returns false.
      const crossOrgId = randomUUID();
      const crossOrgRes = await workerPool.query<{ ok: boolean }>(
        'SELECT ludy_sign.ca_connection_reseal($1::uuid, $2::uuid, $3::text, $4::text, $5::text, $6::text) AS ok',
        [crossOrgId, orgCaSave.body.id, nextKey.id, orgEnvSha, thirdKey.id, 'bmV3'],
      );
      expect(crossOrgRes.rows[0]?.ok).toBe(false);

      // 8. Disabled owner account is counted as inactive and skipped by reseal.
      const memberVnptSave = await rpc<SignCaConnectionRecord>('sign/ca/member_save_connection', memberA, {
        provider: 'vnpt_smartca',
        label: 'Member A VNPT Disabled Owner',
        certRef: 'member-a-vnpt-disabled-owner',
        status: 'active',
        credentials: {
          provider: 'vnpt_smartca',
          spId: 'disabled-owner-sp',
          spPassword: 'disabled-owner-password',
          userId: '079090009999',
        },
      });
      expect(memberVnptSave.status).toBe(200);

      await adminClient.query(
        `UPDATE ludy_kernel.user_account SET disabled_at = pg_catalog.now() WHERE id = $1::uuid`,
        [memberA.userId],
      );
      try {
        const inactiveOutcome = await resealCredentials({
          runtime: workerRuntime,
          broker: rotatedBroker,
          workerDb,
        });
        expect(inactiveOutcome.resealed).toBe(0);
        expect(inactiveOutcome.leftActive).toBe(0);
        expect(inactiveOutcome.leftInactive).toBe(1);
        expect(inactiveOutcome.unopenable).toEqual([]);
      } finally {
        await adminClient.query(
          `UPDATE ludy_kernel.user_account SET disabled_at = NULL WHERE id = $1::uuid`,
          [memberA.userId],
        );
      }
    } finally {
      await adminClient.end();
    }
  }, 120_000);
});
