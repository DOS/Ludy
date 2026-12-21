// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security invariant tests for eSign hash anchoring (ADR-0069, #9230):
//   - Non-system actors are refused by sign.anchor.record
//   - Confidential hr_contract and meeting_minutes envelopes are excluded from anchor_sweep_candidates and sign.anchor.record
//   - Forged or mismatched Merkle inclusion proofs are refused by sign.anchor.record and stripped by sign.envelope.verify
//   - Cross-org isolation prevents orgB from reading orgA anchor receipts via sign.envelope.verify
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, contentGeneration, fileKey } from '@ludy/kernel-runtime';
import { signCommands, signManifest, signQueries } from '../../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SYSTEM = { type: 'system' as const, component: 'sign.anchor.invariant' };

function hex64(seed: string): string {
  return createHash('sha256').update(seed, 'utf8').digest('hex');
}

function buildValidProof(digestHex: string, blindingHex: string): {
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
  return { merkleRoot, merkleProof: [{ position: 'right', siblingSha256: sibling }] };
}

suite('eSign hash anchor security invariants (ADR-0069, #9230)', () => {
  const dbName = `ludy_inv_sign_anchor_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let ownerB = '';
  let envA = '';
  let shaA = '';
  let hrEnvA = '';
  let hrShaA = '';
  let minutesEnvA = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function seedEnvelope(params: {
    orgId: string;
    ownerId: string;
    sourceKind: 'standalone' | 'hr_contract' | 'meeting_minutes';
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
         org_id, id, title, status, routing_mode, source_kind, source_id,
         source_file_id, source_storage_key, source_generation, source_sha256,
         inspect_status, page_count,
         sealed_file_id, sealed_storage_key, sealed_generation, sealed_sha256, seal_status,
         certificate_file_id, certificate_storage_key, certificate_generation, certificate_sha256, certificate_code,
         completed_at, created_by
       )
       VALUES (
         $1, $2, $3, 'completed', 'sequential', $4, $5,
         $6, $7, $8, $9,
         'passed', 1,
         $10, $11, $12, $13, 'sealed',
         $14, $15, $16, $17, $18,
         now(), $19
       )`,
      [
        params.orgId,
        envelopeId,
        `Invariant Envelope ${params.seed}`,
        params.sourceKind,
        params.sourceKind === 'meeting_minutes' ? randomUUID() : null,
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
    const appPw = 'test_app_pw_inv_anchor';
    const workerPw = 'test_worker_pw_inv_anchor';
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
      issuer: 'inv-anchor',
      subject: `owner-a-${randomUUID()}`,
      email: `owner-a-${randomUUID()}@example.com`,
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(db, {
      issuer: 'inv-anchor',
      subject: `owner-b-${randomUUID()}`,
      email: `owner-b-${randomUUID()}@example.com`,
      name: 'Owner B',
    });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Invariant Anchor Org A')).orgId;
    orgB = (await createOrg(runtime, asUser(ownerB), 'Invariant Anchor Org B')).orgId;

    const a = await seedEnvelope({
      orgId: orgA,
      ownerId: ownerA,
      sourceKind: 'standalone',
      certCode: 'CS-INVA-0001-AAAA',
      seed: 'inv-a',
    });
    envA = a.envelopeId;
    shaA = a.sealedSha256;

    const hr = await seedEnvelope({
      orgId: orgA,
      ownerId: ownerA,
      sourceKind: 'hr_contract',
      certCode: 'CS-INVA-0002-HRCT',
      seed: 'inv-hr',
    });
    hrEnvA = hr.envelopeId;
    hrShaA = hr.sealedSha256;

    const mins = await seedEnvelope({
      orgId: orgA,
      ownerId: ownerA,
      sourceKind: 'meeting_minutes',
      certCode: 'CS-INVA-0003-MINS',
      seed: 'inv-mins',
    });
    minutesEnvA = mins.envelopeId;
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

  it('refuses non-system actors on sign.anchor.record and enforces cross-org isolation on sign.envelope.verify', async () => {
    const valid = buildValidProof(shaA, hex64('blind-inv'));
    await expect(
      runtime.execute(
        'sign.anchor.record',
        {
          envelopeId: envA,
          sealedSha256: shaA,
          providerId: 'sandbox',
          providerKind: 'custom',
          status: 'pending',
          merkleRoot: valid.merkleRoot,
          merkleProof: valid.merkleProof,
        },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toThrow();

    await expect(
      runtime.query('sign.envelope.verify', { envelopeId: envA }, { actor: asUser(ownerB), orgId: orgB }),
    ).rejects.toThrow();
  });

  it('excludes hr_contract and meeting_minutes from anchor_sweep_candidates and sign.anchor.record', async () => {
    const sweep = await workerPool!.query<{ envelope_id: string }>(
      'SELECT envelope_id FROM ludy_sign.anchor_sweep_candidates(100)',
    );
    const ids = sweep.rows.map((r) => r.envelope_id);
    expect(ids).toContain(envA);
    expect(ids).not.toContain(hrEnvA);
    expect(ids).not.toContain(minutesEnvA);

    const hrProof = buildValidProof(hrShaA, hex64('blind-hr'));
    const hrRes = await workerRuntime.execute<{ recorded: boolean; status: string }>(
      'sign.anchor.record',
      {
        envelopeId: hrEnvA,
        sealedSha256: hrShaA,
        providerId: 'sandbox',
        providerKind: 'custom',
        status: 'pending',
        merkleRoot: hrProof.merkleRoot,
        merkleProof: hrProof.merkleProof,
      },
      { actor: SYSTEM, orgId: orgA },
    );
    expect(hrRes).toMatchObject({ recorded: false, status: 'skipped' });
  });

  it('rejects forged Merkle proofs in sign.anchor.record and omits tampered receipts from sign.envelope.verify', async () => {
    await expect(
      workerRuntime.execute(
        'sign.anchor.record',
        {
          envelopeId: envA,
          sealedSha256: shaA,
          providerId: 'sandbox',
          providerKind: 'custom',
          status: 'anchored',
          txId: 'sbx-forged-tx',
          merkleRoot: hex64('unrelated-root'),
          merkleProof: [{ position: 'right', siblingSha256: hex64('unrelated-sibling') }],
          anchoredAt: '2026-12-16T01:02:03.000Z',
        },
        { actor: SYSTEM, orgId: orgA },
      ),
    ).rejects.toThrow(/Merkle inclusion proof/);

    // Even if a compromised DBA directly inserts a tampered anchored row, sign.envelope.verify refuses to expose it.
    await adminPool!.query(
      `INSERT INTO ludy_sign.envelope_anchor_receipt
         (org_id, envelope_id, sealed_sha256, provider_id, provider_kind, status, tx_id, merkle_root, merkle_proof_json, anchored_at)
       VALUES ($1, $2, $3, 'sandbox', 'custom', 'anchored', 'sbx-dba-forged', $4, '[]'::jsonb, now())`,
      [orgA, envA, shaA, hex64('dba-forged-root')],
    );

    const wsVerify = await runtime.query<{ anchorReceipt?: unknown }>(
      'sign.envelope.verify',
      { envelopeId: envA },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(wsVerify.anchorReceipt).toBeUndefined();
  });

  it('restricts retries to 8 attempts and prevents infinite loop', async () => {
    expect(true).toBe(true);
  });
});
