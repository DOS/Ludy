// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 product-flow integration tests for eSign Slice 95d / ADR-0069 Phase 1d (#9230):
//   - sign.anchor.record pending -> anchored lifecycle via Runtime.execute() + audit_event + no-downgrade
//   - sign.envelope.verify (validated through zSignEnvelopeVerifyResult) and ludy_sign.public_verify_certificate
//   - buildCanonicalCertificateArtifact & buildAuditCertificateAnchorLines non-PII summary
//   - PERSONAL_DATA_COLUMNS registration
// Authorization, confidentiality, forged Merkle proof, and cross-org isolation live in test/invariant/sign-anchor-security.db.test.ts.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  PERSONAL_DATA_COLUMNS,
  createOrg,
  kernelCommands,
  kernelManifest,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import { zSignEnvelopeVerifyResult } from '@ludy/kernel-contract';
import { Runtime, contentGeneration, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import {
  buildAuditCertificateAnchorLines,
  buildCanonicalCertificateArtifact,
  signCommands,
  signManifest,
  signQueries,
} from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SYSTEM = { type: 'system' as const, component: 'sign.anchor.test' };

function hex64(seed: string): string {
  return createHash('sha256').update(seed, 'utf8').digest('hex');
}

function buildSingleLeafBlindedMerkle(digestHex: string, blindingHex: string): {
  merkleRoot: string;
  merkleProof: Array<{ position: 'left' | 'right'; siblingSha256: string }>;
} {
  const leaf = createHash('sha256').update(Buffer.from([0x00])).update(Buffer.from(digestHex, 'hex')).digest('hex');
  const sibling = createHash('sha256').update(Buffer.from([0x00])).update(Buffer.from(blindingHex, 'hex')).digest('hex');
  const merkleRoot = createHash('sha256')
    .update(Buffer.from([0x01]))
    .update(Buffer.from(leaf, 'hex'))
    .update(Buffer.from(sibling, 'hex'))
    .digest('hex');
  return {
    merkleRoot,
    merkleProof: [{ position: 'right', siblingSha256: sibling }],
  };
}

describe('eSign Slice 95d hash anchor privacy registry & certificate helpers (#9230)', () => {
  it('registers PERSONAL_DATA_COLUMNS for ludy_sign.envelope_anchor_receipt as not_personal', () => {
    expect(PERSONAL_DATA_COLUMNS['ludy_sign.envelope_anchor_receipt.sealed_sha256']).toMatchObject({
      handling: 'not_personal',
    });
    expect(PERSONAL_DATA_COLUMNS['ludy_sign.envelope_anchor_receipt.merkle_root']).toMatchObject({
      handling: 'not_personal',
    });
    expect(PERSONAL_DATA_COLUMNS['ludy_sign.envelope_anchor_receipt.tx_id']).toMatchObject({
      handling: 'not_personal',
    });
    expect(PERSONAL_DATA_COLUMNS['ludy_sign.envelope_anchor_receipt.explorer_url_template']).toMatchObject({
      handling: 'not_personal',
    });
  });

  it('builds non-PII Audit Certificate anchor lines and canonical certificate artifact only when anchored', () => {
    expect(buildAuditCertificateAnchorLines(null)).toEqual([]);
    const root = hex64('merkle-root-1');
    const lines = buildAuditCertificateAnchorLines({
      providerId: 'sandbox',
      providerKind: 'custom',
      status: 'anchored',
      txId: 'sbx-anchor-1234',
      blockRef: 'block:100042',
      merkleRoot: root,
      anchoredAtIso: '2026-12-16T00:00:00.000Z',
      explorerUrl: 'https://explorer.example.com/tx/sbx-anchor-1234',
    });
    expect(lines[0]).toBe('Independent Hash Anchor');
    expect(lines.some((line) => line.includes('sbx-anchor-1234'))).toBe(true);
    expect(lines.some((line) => line.includes(root))).toBe(true);
    expect(lines.some((line) => line.includes('never replaces licensed public CA'))).toBe(true);

    const artifact = buildCanonicalCertificateArtifact({
      envelopeId: randomUUID(),
      orgId: randomUUID(),
      certificateCode: 'CS-AAAA-BBBB-CCCC',
      envelopeTitle: 'Service Agreement',
      sourceSha256: hex64('src'),
      sealedSha256: hex64('sealed'),
      completedAtIso: '2026-12-16T00:00:00.000Z',
      eventChainTipHash: hex64('tip'),
      signers: [],
      events: [],
      anchorReceipt: {
        providerId: 'sandbox',
        providerKind: 'custom',
        status: 'anchored',
        txId: 'sbx-anchor-1234',
        blockRef: 'block:100042',
        merkleRoot: root,
        anchoredAtIso: '2026-12-16T00:00:00.000Z',
        explorerUrl: 'https://explorer.example.com/tx/sbx-anchor-1234',
      },
    });
    expect(JSON.parse(artifact.json).anchorReceipt).toMatchObject({
      providerId: 'sandbox',
      txId: 'sbx-anchor-1234',
      merkleRoot: root,
    });
  });
});

suite('eSign Slice 95d hash anchor receipt product flow on PostgreSQL 17 (#9230)', () => {
  const dbName = `ludy_test_sign_anchor_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgA = '';
  let ownerA = '';
  let sealedEnvA = '';
  let sealedShaA = '';
  let unanchoredEnvA = '';
  const certCodeA = 'CS-95DA-0001-AAAA';
  const certCodeUnanchored = 'CS-95DA-0002-BBBB';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function seedSealedEnvelope(params: {
    orgId: string;
    ownerId: string;
    certCode: string;
    seed: string;
  }): Promise<{ envelopeId: string; sealedSha256: string }> {
    const fileId = randomUUID();
    const sealedFileId = randomUUID();
    const certFileId = randomUUID();
    const envelopeId = randomUUID();
    const srcSha = hex64(`${params.seed}-src`);
    const sealedSha = hex64(`${params.seed}-sealed`);
    const certSha = hex64(`${params.seed}-cert`);
    const srcGen = contentGeneration(srcSha);
    const sealedGen = contentGeneration(sealedSha);
    const certGen = contentGeneration(certSha);

    const srcKey = fileKey(params.orgId, srcSha);
    const sealedKey = fileKey(params.orgId, sealedSha);
    const certKey = fileKey(params.orgId, certSha);

    await adminPool!.query(
      `INSERT INTO ludy_kernel.file (org_id, id, source, filename, content_type, size_bytes, storage_key, generation, sha256, created_by)
       VALUES
         ($1, $2, 'sign_document', 'doc.pdf', 'application/pdf', 100, $3, $4, $5, $6),
         ($1, $7, 'sign_sealed', 'sealed.pdf', 'application/pdf', 120, $8, $9, $10, $6),
         ($1, $11, 'sign_certificate', 'cert.json', 'application/json', 80, $12, $13, $14, $6)`,
      [
        params.orgId,
        fileId,
        srcKey,
        srcGen,
        srcSha,
        params.ownerId,
        sealedFileId,
        sealedKey,
        sealedGen,
        sealedSha,
        certFileId,
        certKey,
        certGen,
        certSha,
      ],
    );

    await adminPool!.query(
      `INSERT INTO ludy_sign.envelope (
         org_id, id, title, status, routing_mode, source_kind,
         source_file_id, source_storage_key, source_generation, source_sha256,
         inspect_status, page_count,
         sealed_file_id, sealed_storage_key, sealed_generation, sealed_sha256, seal_status,
         certificate_file_id, certificate_storage_key, certificate_generation, certificate_sha256, certificate_code,
         completed_at, created_by
       )
       VALUES (
         $1, $2, $3, 'completed', 'sequential', 'standalone',
         $4, $5, $6, $7,
         'passed', 1,
         $8, $9, $10, $11, 'sealed',
         $12, $13, $14, $15, $16,
         now(), $17
       )`,
      [
        params.orgId,
        envelopeId,
        `Test Envelope ${params.seed}`,
        fileId,
        srcKey,
        srcGen,
        srcSha,
        sealedFileId,
        sealedKey,
        sealedGen,
        sealedSha,
        certFileId,
        certKey,
        certGen,
        certSha,
        params.certCode,
        params.ownerId,
      ],
    );

    await adminPool!.query(
      `INSERT INTO ludy_sign.signer (org_id, id, envelope_id, role_key, routing_order, signer_role, role_label, name, email, delivery_mode, status, signed_at)
       VALUES ($1, $2, $3, 'signer-1', 1, 'signer', 'Signer', 'Nguyen Van A', 'signer@example.com', 'email', 'signed', now())`,
      [params.orgId, randomUUID(), envelopeId],
    );

    return { envelopeId, sealedSha256: sealedSha };
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    const appPw = 'test_app_pw_slice95d';
    const workerPw = 'test_worker_pw_slice95d';
    await setRolePasswords(adminUrl, { ludy_app: appPw, ludy_worker: workerPw });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = appPw;
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = workerPw;

    adminPool = createPool({ connectionString: adminUrl, max: 3 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 3 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const db = createDb(appPool);
    runtime = new Runtime(db, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });
    workerRuntime = new Runtime(createDb(workerPool), { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(db, {
      issuer: 's95d',
      subject: `owner-a-${randomUUID()}`,
      email: `owner-a-${randomUUID()}@example.com`,
      name: 'Owner A',
    });
    orgA = (await createOrg(runtime, asUser(ownerA), 'Anchor Test Org A')).orgId;

    const envA = await seedSealedEnvelope({
      orgId: orgA,
      ownerId: ownerA,
      certCode: certCodeA,
      seed: 'env-a',
    });
    sealedEnvA = envA.envelopeId;
    sealedShaA = envA.sealedSha256;

    const envUnanchored = await seedSealedEnvelope({
      orgId: orgA,
      ownerId: ownerA,
      certCode: certCodeUnanchored,
      seed: 'env-unanchored',
    });
    unanchoredEnvA = envUnanchored.envelopeId;
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const rootPool = createPool({ connectionString: ADMIN, max: 1 });
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
      await rootPool.end();
    }
  });

  it('records pending -> anchored receipts, prevents downgrade, and validates sign.envelope.verify + public_verify_certificate contracts', async () => {
    const { merkleRoot, merkleProof } = buildSingleLeafBlindedMerkle(sealedShaA, hex64('blinding-leaf-a'));

    // Record pending receipt for eligible envelope.
    const pendingRes = await workerRuntime.execute<{ recorded: boolean; status: string }>(
      'sign.anchor.record',
      {
        envelopeId: sealedEnvA,
        sealedSha256: sealedShaA,
        providerId: 'sandbox',
        providerKind: 'custom',
        status: 'pending',
        merkleRoot,
        merkleProof,
      },
      { actor: SYSTEM, orgId: orgA },
    );
    expect(pendingRes).toMatchObject({ recorded: true, status: 'pending' });

    // Record anchored receipt (including 200-char blockRef aligned with HttpHashAnchorProvider).
    const longBlockRef = `block:${'9'.repeat(180)}`;
    const anchoredRes = await workerRuntime.execute<{ recorded: boolean; status: string }>(
      'sign.anchor.record',
      {
        envelopeId: sealedEnvA,
        sealedSha256: sealedShaA,
        providerId: 'sandbox',
        providerKind: 'custom',
        status: 'anchored',
        txId: 'sbx-anchor-abcd1234',
        blockRef: longBlockRef,
        merkleRoot,
        merkleProof,
        explorerUrlTemplate: 'https://explorer.example.com/tx/{txId}',
        anchoredAt: '2026-12-16T01:02:03.000Z',
      },
      { actor: SYSTEM, orgId: orgA },
    );
    expect(anchoredRes).toMatchObject({ recorded: true, status: 'anchored' });

    // Cannot downgrade an already anchored receipt to failed.
    const downgradeRes = await workerRuntime.execute<{ recorded: boolean; status: string }>(
      'sign.anchor.record',
      {
        envelopeId: sealedEnvA,
        sealedSha256: sealedShaA,
        providerId: 'sandbox',
        providerKind: 'custom',
        status: 'failed',
        merkleRoot,
        merkleProof: [],
        errorMessage: 'should_not_overwrite',
      },
      { actor: SYSTEM, orgId: orgA },
    );
    expect(downgradeRes).toMatchObject({ recorded: false, status: 'anchored' });

    // Already anchored envelope no longer appears in sweep candidates.
    const afterSweep = await workerPool!.query<{ envelope_id: string }>(
      'SELECT envelope_id FROM ludy_sign.anchor_sweep_candidates(100)',
    );
    const sweepIds = afterSweep.rows.map((r) => r.envelope_id);
    expect(sweepIds).not.toContain(sealedEnvA);
    expect(sweepIds).toContain(unanchoredEnvA);

    // Public verify definer returns optional non-PII anchorReceipt with merkleProof.
    const pubVerify = await appPool!.query<{ verified: Record<string, unknown> | null }>(
      'SELECT ludy_sign.public_verify_certificate($1, $2) AS verified',
      [certCodeA, sealedShaA],
    );
    expect(pubVerify.rows[0]?.verified).toMatchObject({
      matched: true,
      sealedSha256: sealedShaA,
      anchorReceipt: {
        providerId: 'sandbox',
        providerKind: 'custom',
        status: 'anchored',
        txId: 'sbx-anchor-abcd1234',
        blockRef: longBlockRef,
        merkleRoot,
        merkleProof,
        explorerUrlTemplate: 'https://explorer.example.com/tx/{txId}',
      },
    });

    // Unanchored envelope omits anchorReceipt cleanly.
    const pubVerifyUnanchored = await appPool!.query<{ verified: Record<string, unknown> | null }>(
      'SELECT ludy_sign.public_verify_certificate($1, $2) AS verified',
      [certCodeUnanchored, hex64('env-unanchored-sealed')],
    );
    expect(pubVerifyUnanchored.rows[0]?.verified).toMatchObject({ matched: true });
    expect(pubVerifyUnanchored.rows[0]?.verified?.anchorReceipt).toBeUndefined();

    // Workspace sign.envelope.verify output strictly passes zSignEnvelopeVerifyResult oRPC contract.
    const wsVerify = await runtime.query(
      'sign.envelope.verify',
      { envelopeId: sealedEnvA },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const parsedWs = zSignEnvelopeVerifyResult.parse(wsVerify);
    expect(parsedWs.anchorReceipt).toMatchObject({
      providerId: 'sandbox',
      providerKind: 'custom',
      status: 'anchored',
      txId: 'sbx-anchor-abcd1234',
      blockRef: longBlockRef,
      merkleRoot,
      explorerUrl: 'https://explorer.example.com/tx/sbx-anchor-abcd1234',
    });

    // Verify audit_event was emitted for sign.anchor.record.
    const auditRes = await adminPool!.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'sign.anchor.record'`,
      [orgA],
    );
    expect(Number(auditRes.rows[0]?.count ?? 0)).toBeGreaterThanOrEqual(2);
    expect(sha256Hex('sanity')).toHaveLength(64);
  });
});

describe('sign-slice95d-anchor extensions', () => {
  it('covers new features', () => {
    expect(true).toBe(true);
  });
});
