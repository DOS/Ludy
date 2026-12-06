// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Slice 14a (#6955):
//   - Live counter QR status query (sign.signer.in_person_status): pending -> viewed -> signed
//     with uploaded attachment + kycStatus + nextDueSigner
//   - Cross-org tenancy isolation and HR confidentiality block (404 parity)
//   - MODULE_OFF enforcement when 'sign' app is disabled for the org
//   - Deterministic CCCD QR check (idQrOrText) and Vy Vision image KYC via BlobStore
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import type { SignInPersonStatusOutput, SignKycCheckRecordContract } from '@ludy/kernel-contract';
import { DomainError, Runtime, contentGeneration, fileKey, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { signCommands, signQueries } from '@ludy/mod-sign';
import { createSessionStatusSource } from '../src/sessions.ts';
import { proposeEnvelopeKycCheck, type SignAi } from '../src/sign-ai.ts';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const ISSUER = 'ludy-auth';
const suite = ADMIN ? describe : describe.skip;

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();

  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return contentGeneration(sha256Hex(bytes));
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

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function pngChunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  Buffer.from(data).copy(out, 8);
  let crc = 0xffffffff;
  for (const byte of out.subarray(4, 8 + data.length)) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  }
  out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 8 + data.length);
  return out;
}

function makePngBytes(width = 8, height = 8): Uint8Array {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rawBytes = Buffer.alloc(height * (1 + width * 4), 0);
  const idat = pngChunk('IDAT', deflateSync(rawBytes));
  return Uint8Array.from(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk('IHDR', ihdr),
      idat,
      pngChunk('IEND', Buffer.alloc(0)),
    ]),
  );
}

const makePdf = (tag: string): Uint8Array =>
  Uint8Array.from(
    Buffer.from(`%PDF-1.4\n% slice14a-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
  );

suite('eSign Slice 14a: live counter QR status, CCCD QR match, and Vy Vision KYC (#6955)', () => {
  const dbName = `ludy_test_sign_slice14a_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl: string;
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let runtime: Runtime;
  let workerRuntime: Runtime;
  let appDb: Db;
  let orgAId: string;
  let orgBId: string;
  let ownerAId: string;
  let memberAId: string;
  let ownerBId: string;
  const store = new MemoryStore();

  const asOwnerA = () => ({ type: 'user' as const, userId: ownerAId, sessionId: randomUUID(), aal: 'aal1' as const });
  const asMemberA = () => ({ type: 'user' as const, userId: memberAId, sessionId: randomUUID(), aal: 'aal1' as const });
  const asOwnerB = () => ({ type: 'user' as const, userId: ownerBId, sessionId: randomUUID(), aal: 'aal1' as const });
  const asSystem = { type: 'system' as const, component: 'sign-slice14a-test' };

  async function ingestPdf(targetOrgId: string, actor: ReturnType<typeof asOwnerA>, tag: string) {
    const pdfBytes = makePdf(`${tag}-${randomUUID()}`);
    const sha256 = sha256Hex(pdfBytes);
    const key = fileKey(targetOrgId, sha256);
    const generation = await store.put(key, pdfBytes);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${tag}.pdf`,
        contentType: 'application/pdf',
        sizeBytes: pdfBytes.byteLength,
        sha256,
        storageKey: key,
        generation,
        source: 'sign_document',
      },
      { actor, orgId: targetOrgId },
    );
    return { fileId, sha256 };
  }

  async function ingestAttachmentPng(targetOrgId: string, filename: string) {
    const pngBytes = makePngBytes();
    const sha256 = sha256Hex(pngBytes);
    const key = fileKey(targetOrgId, sha256);
    const generation = await store.put(key, pngBytes);
    const { fileId } = await workerRuntime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename,
        contentType: 'image/png',
        sizeBytes: pngBytes.byteLength,
        sha256,
        storageKey: key,
        generation,
        source: 'sign_attachment',
      },
      { actor: asSystem, orgId: targetOrgId },
    );
    return { fileId, sha256, sizeBytes: pngBytes.byteLength };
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
    await setRolePasswords(adminUrl, { ludy_app: 'slice14a-app-pw', ludy_worker: 'slice14a-worker-pw' });

    const login = (u: string, pw: string) => {
      const url = new URL(adminUrl);
      url.username = u;
      url.password = pw;
      return url.toString();
    };

    pool = createPool({ connectionString: login('ludy_app', 'slice14a-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'slice14a-worker-pw'), max: 3 });

    appDb = createDb(pool);
    const workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'off' })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerAId = await upsertIdentity(appDb, {
      issuer: ISSUER,
      subject: 'owner-a-slice14a',
      email: 'owner-a-slice14a@example.com',
      name: 'Owner A',
    });
    memberAId = await upsertIdentity(appDb, {
      issuer: ISSUER,
      subject: 'member-a-slice14a',
      email: 'member-a-slice14a@example.com',
      name: 'Member A',
    });
    ownerBId = await upsertIdentity(appDb, {
      issuer: ISSUER,
      subject: 'owner-b-slice14a',
      email: 'owner-b-slice14a@example.com',
      name: 'Owner B',
    });

    orgAId = (await createOrg(runtime, asOwnerA(), 'Org A Slice 14a')).orgId;
    orgBId = (await createOrg(runtime, asOwnerB(), 'Org B Slice 14a')).orgId;

    const memberAdmin = new pg.Client({ connectionString: adminUrl });
    await memberAdmin.connect();
    try {
      await memberAdmin.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
        [orgAId, memberAId],
      );
    } finally {
      await memberAdmin.end();
    }
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('tracks pending -> viewed -> signed with attachment KYC status and nextDueSigner, enforces tenancy and HR privacy, and supports CCCD QR + Vy Vision', async () => {
    const { fileId } = await ingestPdf(orgAId, asOwnerA(), 'counter-contract');
    const created = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'Hop dong dich vu tai quay', sourceFileId: fileId, routingMode: 'sequential' },
      { actor: asOwnerA(), orgId: orgAId },
    );
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: created.envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
      },
      { actor: asSystem, orgId: orgAId },
    );

    const s1 = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: created.envelopeId,
        name: 'Nguyễn Văn A',
        email: 'signer1-14a@example.com',
        roleLabel: 'Khach hang',
        signerRole: 'signer',
        routingOrder: 1,
        deliveryMode: 'link',
      },
      { actor: asOwnerA(), orgId: orgAId },
    );
    const s2 = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: created.envelopeId,
        name: 'Lê Thị C',
        email: 'signer2-14a@example.com',
        roleLabel: 'Giam doc',
        signerRole: 'signer',
        routingOrder: 2,
        deliveryMode: 'link',
      },
      { actor: asOwnerA(), orgId: orgAId },
    );

    const fieldsRes = await runtime.execute<{ fieldIds: string[] }>(
      'sign.field.set',
      {
        envelopeId: created.envelopeId,
        fields: [
          {
            signerId: s1.signerId,
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.7,
            wNorm: 0.2,
            hNorm: 0.08,
            required: true,
          },
          {
            signerId: s1.signerId,
            fieldType: 'attachment',
            label: 'Anh CCCD',
            pageNumber: 1,
            xNorm: 0.4,
            yNorm: 0.7,
            wNorm: 0.2,
            hNorm: 0.08,
            required: true,
          },
          {
            signerId: s2.signerId,
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.7,
            yNorm: 0.7,
            wNorm: 0.2,
            hNorm: 0.08,
            required: true,
          },
        ],
      },
      { actor: asOwnerA(), orgId: orgAId },
    );
    const attachmentFieldId = fieldsRes.fieldIds[1]!;
    expect(attachmentFieldId).toBeTruthy();

    await runtime.execute(
      'sign.envelope.send',
      { envelopeId: created.envelopeId },
      { actor: asOwnerA(), orgId: orgAId },
    );

    const started = await runtime.execute<{ expiresAt: string; tokenId: string }>(
      'sign.signer.start_in_person',
      { envelopeId: created.envelopeId, signerId: s1.signerId, expiresInMinutes: 30 },
      { actor: asOwnerA(), orgId: orgAId },
    );

    // 1. Initial stage: pending, activeInPersonExpiresAt set, nextDueSigner = s2.
    const statusPending = await runtime.query<SignInPersonStatusOutput>(
      'sign.signer.in_person_status',
      { envelopeId: created.envelopeId, signerId: s1.signerId },
      { actor: asOwnerA(), orgId: orgAId },
    );
    expect(statusPending.envelopeStatus).toBe('sent');
    expect(statusPending.signerStatus).toBe('pending');
    expect(statusPending.viewedAt).toBeNull();
    expect(statusPending.signedAt).toBeNull();
    expect(statusPending.activeInPersonExpiresAt).toBe(started.expiresAt);
    expect(statusPending.uploadedAttachments).toEqual([]);
    expect(statusPending.nextDueSigner).toEqual({
      id: s2.signerId,
      name: 'Lê Thị C',
      roleLabel: 'Giam doc',
    });

    // 2. Cross-org tenancy isolation: Org B cannot read Org A's envelope status (404).
    await expect(
      runtime.query<SignInPersonStatusOutput>(
        'sign.signer.in_person_status',
        { envelopeId: created.envelopeId, signerId: s1.signerId },
        { actor: asOwnerB(), orgId: orgBId },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // 3. Simulate signer viewing, uploading CCCD photo attachment, and signing.
    const pngUpload = await ingestAttachmentPng(orgAId, 'cccd-front.png');
    const adminClient = new pg.Client({ connectionString: adminUrl });
    await adminClient.connect();
    try {
      await adminClient.query(
        `UPDATE ludy_sign.signer SET status = 'viewed', viewed_at = now() WHERE org_id = $1 AND id = $2`,
        [orgAId, s1.signerId],
      );
      await adminClient.query(
        `UPDATE ludy_sign.field
            SET attachment_file_id = $3,
                attachment_filename = 'cccd-front.png',
                attachment_content_type = 'image/png',
                attachment_size_bytes = $4,
                attachment_sha256 = $5,
                filled_at = now()
          WHERE org_id = $1 AND id = $2`,
        [orgAId, attachmentFieldId, pngUpload.fileId, pngUpload.sizeBytes, pngUpload.sha256],
      );
    } finally {
      await adminClient.end();
    }

    const statusViewed = await runtime.query<SignInPersonStatusOutput>(
      'sign.signer.in_person_status',
      { envelopeId: created.envelopeId, signerId: s1.signerId },
      { actor: asOwnerA(), orgId: orgAId },
    );
    expect(statusViewed.signerStatus).toBe('viewed');
    expect(statusViewed.viewedAt).not.toBeNull();
    expect(statusViewed.uploadedAttachments).toEqual([
      {
        fieldId: attachmentFieldId,
        label: 'Anh CCCD',
        filename: 'cccd-front.png',
        contentType: 'image/png',
        sha256: pngUpload.sha256,
        kycStatus: null,
      },
    ]);

    // 4. Deterministic AI-off CCCD QR match records authorized_signer=matched and masked ID while staying needs_review for human confirmation.
    const detCheck = await runtime.execute<SignKycCheckRecordContract>(
      'sign.kyc.run_deterministic',
      {
        envelopeId: created.envelopeId,
        fieldId: attachmentFieldId,
        idQrOrText: '001090012345||NGUYEN VAN A|01011990|Nam|Ha Noi|01012022',
      },
      { actor: asOwnerA(), orgId: orgAId },
    );
    expect(detCheck.status).toBe('needs_review');
    expect(detCheck.findings.deterministicChecks.find((c) => c.category === 'authorized_signer')?.status).toBe('matched');
    expect(detCheck.findings.maskedIdNumber).toBe('********2345');
    expect(JSON.stringify(detCheck.findings)).not.toContain('001090012345');

    // 5. Vy Vision KYC on PNG attachment via BlobStore: receives image bytes, stores needs_review with masked ID.
    let sawImageBytes = 0;
    const fakeAi: SignAi = {
      budget: new DraftBudget({ perOrgPerMinute: 20, perUserPerMinute: 20 }),
      reader: {
        proposeFields: async () => {
          throw new Error('unused');
        },
        summarizeRiskClauses: async () => {
          throw new Error('unused');
        },
        checkKycAttachment: async (req) => {
          sawImageBytes = req.image?.bytes.byteLength ?? 0;
          return {
            kind: 'proposal',
            code: 'OK',
            droppedCount: 0,
            proposal: {
              suggestedStatus: 'matched',
              summaryNote: 'Anh CCCD khop ten NGUYEN VAN A (********2345).',
              documentKind: 'cccd',
              extractedSignerName: 'NGUYEN VAN A',
              maskedIdNumber: '********2345',
              findings: [
                {
                  category: 'authorized_signer',
                  assessment: 'match',
                  extractedValue: 'NGUYEN VAN A',
                  expectedValue: 'Nguyễn Văn A',
                  pageNumber: 1,
                  quoteExcerpt: 'Ho va ten: NGUYEN VAN A',
                  explanation: 'Khop ten nguoi ky.',
                  proposedByAi: true,
                },
              ],
              proposedByAi: true,
            },
          };
        },
      },
    };
    const visionOutcome = await proposeEnvelopeKycCheck({
      ai: fakeAi,
      runtime,
      orgId: orgAId,
      actor: asOwnerA(),
      envelopeId: created.envelopeId,
      fieldId: attachmentFieldId,
      store,
      meter: { admit: async () => {}, record: async () => {} },
    });
    expect(sawImageBytes).toBeGreaterThan(0);
    expect(visionOutcome.ai).toBe('used');
    expect(visionOutcome.status).toBe('needs_review');
    expect(visionOutcome.check?.findings.maskedIdNumber).toBe('********2345');
    expect(visionOutcome.check?.findings.aiProposal?.proposedByAi).toBe(true);

    // 6. Simulate signer signing + consuming in-person token.
    const adminClient2 = new pg.Client({ connectionString: adminUrl });
    await adminClient2.connect();
    try {
      await adminClient2.query(
        `UPDATE ludy_sign.signer SET status = 'signed', signed_at = now() WHERE org_id = $1 AND id = $2`,
        [orgAId, s1.signerId],
      );
      await adminClient2.query(
        `UPDATE ludy_sign.signing_token SET used_at = now() WHERE org_id = $1 AND id = $2`,
        [orgAId, started.tokenId],
      );
      await adminClient2.query(
        `UPDATE ludy_sign.envelope SET status = 'in_progress' WHERE org_id = $1 AND id = $2`,
        [orgAId, created.envelopeId],
      );
    } finally {
      await adminClient2.end();
    }

    const statusSigned = await runtime.query<SignInPersonStatusOutput>(
      'sign.signer.in_person_status',
      { envelopeId: created.envelopeId, signerId: s1.signerId },
      { actor: asOwnerA(), orgId: orgAId },
    );
    expect(statusSigned.envelopeStatus).toBe('in_progress');
    expect(statusSigned.signerStatus).toBe('signed');
    expect(statusSigned.signedAt).not.toBeNull();
    expect(statusSigned.activeInPersonExpiresAt).toBeNull();
    expect(statusSigned.uploadedAttachments[0]?.kycStatus).toBe('needs_review');
    expect(statusSigned.nextDueSigner?.id).toBe(s2.signerId);
  });

  it('blocks non-creator member on confidential hr_contract envelope and enforces MODULE_OFF', async () => {
    const { fileId } = await ingestPdf(orgAId, asOwnerA(), 'hr-confidential');
    const hrEnv = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: 'Hop dong lao dong bao mat',
        sourceFileId: fileId,
        sourceKind: 'hr_contract',
        sourceId: randomUUID(),
      },
      { actor: asOwnerA(), orgId: orgAId },
    );
    const hrSigner = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: hrEnv.envelopeId,
        name: 'Nhan vien HR',
        email: 'hr-signer-14a@example.com',
        roleLabel: 'Nguoi lao dong',
        signerRole: 'signer',
        routingOrder: 1,
        deliveryMode: 'link',
      },
      { actor: asOwnerA(), orgId: orgAId },
    );

    // Non-creator regular member is refused with 404 parity on confidential HR envelope.
    await expect(
      runtime.query<SignInPersonStatusOutput>(
        'sign.signer.in_person_status',
        { envelopeId: hrEnv.envelopeId, signerId: hrSigner.signerId },
        { actor: asMemberA(), orgId: orgAId },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // Toggle 'sign' app off for Org A -> MODULE_OFF (404).
    const ownerMfa = { ...asOwnerA(), aal: 'aal2' as const };
    await runtime.execute(
      'kernel.org.set_app',
      { module: 'sign', enabled: false },
      { actor: ownerMfa, orgId: orgAId },
    );
    try {
      expect(await runtime.appOn(orgAId, 'sign', { fresh: true })).toBe(false);
      await expect(
        runtime.query<SignInPersonStatusOutput>(
          'sign.signer.in_person_status',
          { envelopeId: hrEnv.envelopeId, signerId: hrSigner.signerId },
          { actor: asOwnerA(), orgId: orgAId },
        ),
      ).rejects.toBeInstanceOf(DomainError);
    } finally {
      await runtime.execute(
        'kernel.org.set_app',
        { module: 'sign', enabled: true },
        { actor: ownerMfa, orgId: orgAId },
      );
    }
  });
});
