// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration & security tests for eSign Wave 6 Package R / Slice 35 (#7880):
//   - sign.signer.in_person_status returns sealStatus, certificateCode, and sourceKind from ludy_sign.envelope
//   - Transitions cleanly from sent (sealStatus: null, certificateCode: null) -> signed & sealed (sealStatus: 'sealed', certificateCode populated)
//   - Preserves 5-minute in-person session minting (expiresInMinutes: 5)
//   - Preserves confidential hr_contract member visibility and cross-tenant org_id isolation
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelManifest,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import {
  SIGN_CERTIFICATE_CODE_PATTERN,
  zSignInPersonStatusOutput,
  type SignInPersonStatusOutput,
} from '@ludy/kernel-contract';
import { Runtime, contentGeneration, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import { generateCertificateCode, hashSigningToken } from '../src/sealing.ts';
import { signCommands, signManifest, signQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('eSign Slice 35 counter QR in-person status seal & sourceKind on PostgreSQL 17 (#7880)', () => {
  const dbName = `ludy_test_sign_s35_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let memberA = '';
  let ownerB = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asSystem = (component: string) => ({ type: 'system' as const, component });

  async function ingestPdf(
    actorUserId: string,
    orgId: string,
    tag: string,
    source: 'sign_document' | 'sign_sealed' = 'sign_document',
  ): Promise<{ fileId: string; sha256: string }> {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-s35-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
    );
    const sha256 = sha256Hex(bytes);
    const actor = source === 'sign_sealed' ? asSystem('sign.worker') : asUser(actorUserId);
    const runner = source === 'sign_sealed' ? workerRuntime : runtime;
    const { fileId } = await runner.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${tag}.pdf`,
        contentType: 'application/pdf',
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey: fileKey(orgId, sha256),
        generation: contentGeneration(sha256),
        source,
      },
      { actor, orgId },
    );
    return { fileId, sha256 };
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 's35-app-pw', ludy_worker: 's35-worker-pw' });

    const loginUrl = (user: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = pw;
      return u.toString();
    };

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: loginUrl('ludy_app', 's35-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: loginUrl('ludy_worker', 's35-worker-pw'), max: 3 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    workerRuntime = new Runtime(workerDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(appDb, { issuer: 'sign-s35', subject: 'owner-a', email: 'owner-a@s35.test', name: 'Owner A' });
    memberA = await upsertIdentity(appDb, { issuer: 'sign-s35', subject: 'member-a', email: 'member-a@s35.test', name: 'Member A' });
    ownerB = await upsertIdentity(appDb, { issuer: 'sign-s35', subject: 'owner-b', email: 'owner-b@s35.test', name: 'Owner B' });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Cong ty Counter QR A')).orgId;
    orgB = (await createOrg(runtime, asUser(ownerB), 'Cong ty Counter QR B')).orgId;

    await adminPool.query(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'member')",
      [orgA, memberA],
    );
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1 });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('returns sealStatus, certificateCode, and sourceKind across sent -> signed -> sealed lifecycle', async () => {
    const srcPdf = await ingestPdf(ownerA, orgA, 'standalone-src', 'sign_document');
    const created = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'Hop dong quay QR 35', sourceFileId: srcPdf.fileId, routingMode: 'sequential' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: created.envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
      },
      { actor: asSystem('sign.worker'), orgId: orgA },
    );

    const added = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: created.envelopeId,
        signerRole: 'signer',
        roleLabel: 'Khach hang',
        name: 'Tran Van Quoc',
        email: 'quoc@s35.test',
        deliveryMode: 'link',
        requireEmailOtp: false,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const fieldSet = await runtime.execute<{ fieldIds: string[] }>(
      'sign.field.set',
      {
        envelopeId: created.envelopeId,
        fields: [
          {
            signerId: added.signerId,
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.2,
            yNorm: 0.7,
            wNorm: 0.25,
            hNorm: 0.08,
            required: true,
            proposedByAi: false,
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    await runtime.execute(
      'sign.envelope.send',
      { envelopeId: created.envelopeId },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // Mint a 5-minute auto-rotating in-person token.
    const started = await runtime.execute<{ token: string; expiresAt: string }>(
      'sign.signer.start_in_person',
      { envelopeId: created.envelopeId, signerId: added.signerId, expiresInMinutes: 5 },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const beforeSign = await runtime.query<SignInPersonStatusOutput>(
      'sign.signer.in_person_status',
      { envelopeId: created.envelopeId, signerId: added.signerId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(zSignInPersonStatusOutput.parse(beforeSign)).toEqual(beforeSign);
    expect(beforeSign.envelopeStatus).toBe('sent');
    expect(beforeSign.sealStatus).toBeNull();
    expect(beforeSign.certificateCode).toBeNull();
    expect(beforeSign.sourceKind).toBe('standalone');
    expect(beforeSign.activeInPersonExpiresAt).not.toBeNull();

    // Customer completes signing using the in-person token.
    const valid1x1Png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const submitRes = await appPool!.query<{ result: { status: string; completed?: boolean; envelopeStatus?: string } }>(
      `SELECT ludy_sign.public_submit($1, true, 'type', 'Tran Van Quoc', $2::jsonb, $3, 'TestAgent/1.0', 'ludy.test') AS result`,
      [
        hashSigningToken(started.token),
        JSON.stringify([
          {
            fieldId: fieldSet.fieldIds[0]!,
            signaturePngBase64: valid1x1Png,
            valueText: 'Tran Van Quoc',
          },
        ]),
        sha256Hex(Uint8Array.from(Buffer.from('203.0.113.35', 'utf8'))),
      ],
    );
    expect(submitRes.rows[0]?.result).toMatchObject({ status: 'ok', completed: true, envelopeStatus: 'completed' });

    // Before seal_complete runs: envelopeStatus is completed, certificateCode is still null.
    const signedUnsealed = await runtime.query<SignInPersonStatusOutput>(
      'sign.signer.in_person_status',
      { envelopeId: created.envelopeId, signerId: added.signerId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(signedUnsealed.envelopeStatus).toBe('completed');
    expect(signedUnsealed.signerStatus).toBe('signed');
    expect(signedUnsealed.certificateCode).toBeNull();
    expect(signedUnsealed.sourceKind).toBe('standalone');

    // Worker completes PDF sealing.
    const sealedPdf = await ingestPdf(ownerA, orgA, 'standalone-sealed', 'sign_sealed');
    const certBytes = Uint8Array.from(Buffer.from(JSON.stringify({ slice: 35 }), 'utf8'));
    const certSha = sha256Hex(certBytes);
    const certFile = await workerRuntime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: 's35-cert.json',
        contentType: 'application/json',
        sizeBytes: certBytes.byteLength,
        sha256: certSha,
        storageKey: fileKey(orgA, certSha),
        generation: contentGeneration(certSha),
        source: 'sign_certificate',
      },
      { actor: asSystem('sign.worker'), orgId: orgA },
    );
    const expectedCode = generateCertificateCode(created.envelopeId, new Date().toISOString(), sealedPdf.sha256);
    await workerRuntime.execute(
      'sign.envelope.seal_complete',
      {
        envelopeId: created.envelopeId,
        outcome: 'sealed',
        certificateCode: expectedCode,
        sealedFileId: sealedPdf.fileId,
        certificateFileId: certFile.fileId,
      },
      { actor: asSystem('sign.worker'), orgId: orgA },
    );

    const afterSeal = await runtime.query<SignInPersonStatusOutput>(
      'sign.signer.in_person_status',
      { envelopeId: created.envelopeId, signerId: added.signerId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(zSignInPersonStatusOutput.parse(afterSeal)).toEqual(afterSeal);
    expect(afterSeal.envelopeStatus).toBe('completed');
    expect(afterSeal.sealStatus).toBe('sealed');
    expect(afterSeal.certificateCode).toBe(expectedCode);
    expect(SIGN_CERTIFICATE_CODE_PATTERN.test(afterSeal.certificateCode ?? '')).toBe(true);
    expect(afterSeal.sourceKind).toBe('standalone');

    // Cross-tenant isolation: Org B owner cannot read Org A's in-person status.
    await expect(
      runtime.query<SignInPersonStatusOutput>(
        'sign.signer.in_person_status',
        { envelopeId: created.envelopeId, signerId: added.signerId },
        { actor: asUser(ownerB), orgId: orgB },
      ),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('returns sourceKind hr_contract for authorized creator and preserves confidential member visibility guard', async () => {
    const hrPdf = await ingestPdf(ownerA, orgA, 'hr-s35', 'sign_document');
    const hrEnv = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: 'Hop dong lao dong bao mat 35',
        sourceFileId: hrPdf.fileId,
        sourceKind: 'hr_contract',
        sourceId: randomUUID(),
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const hrSigner = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: hrEnv.envelopeId,
        signerRole: 'signer',
        roleLabel: 'Nguoi lao dong',
        name: 'Nhan vien HR 35',
        email: 'hr35@s35.test',
        deliveryMode: 'link',
        requireEmailOtp: false,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const ownerStatus = await runtime.query<SignInPersonStatusOutput>(
      'sign.signer.in_person_status',
      { envelopeId: hrEnv.envelopeId, signerId: hrSigner.signerId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(ownerStatus.sourceKind).toBe('hr_contract');
    expect(ownerStatus.sealStatus).toBeNull();
    expect(ownerStatus.certificateCode).toBeNull();

    // Non-creator member is rejected with 404 on confidential HR envelope.
    await expect(
      runtime.query<SignInPersonStatusOutput>(
        'sign.signer.in_person_status',
        { envelopeId: hrEnv.envelopeId, signerId: hrSigner.signerId },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 404 });
  });
});
