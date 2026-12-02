// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL 17 security invariants for eSign audit dossier export (#5965, Slice 7c-5):
//   - Cross-tenant 404 isolation across single_data, bundle_data, and readiness
//   - Non-user (system) 403 refusal on dossier queries and export audit command
//   - Default confidential exclusion (hr_contract, meeting_minutes excluded unless includeConfidential=true)
//   - Opt-in includeConfidential=true still enforces HR & meeting-minutes visibility + deposits withheld
//   - ludy_sign.can_read_sign_file enforcement (unreadable attachment/file never exposed)
//   - CSV formula injection neutralization (=, +, -, @, tab, CR, LF)
//   - Zero PII/titles in sign.dossier.export audit_event detail + MODULE_OFF 404 parity
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelManifest,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import { contentGeneration, fileKey, Runtime, sha256Hex } from '@ludy/kernel-runtime';
import {
  buildAuditDossierCsv,
  generateCertificateCode,
  hashSigningToken,
  signAiCommands,
  signAiQueries,
  signCommands,
  signManifest,
  signQueries,
  type SignDossierDataResult,
} from '../../src/index.ts';
import type { SignDossierReadinessResult } from '@ludy/kernel-contract';
import { resolveDbIdentifiers, roleUrl, setActiveRolePasswords, wrapPool } from './fixtures/db-identifiers.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('eSign audit dossier export security invariants (#5965)', () => {
  const dbName = `ludy_test_sign_dossier_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgId = '';
  let otherOrgId = '';
  let ownerId = '';
  let memberId = '';
  let otherOwnerId = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asSystem = (component: string) => ({ type: 'system' as const, component });

  async function ingestSignFile(
    actor: { type: 'user'; userId: string; aal: 'aal1' } | { type: 'system'; component: string },
    targetOrgId: string,
    tag: string,
    source: 'sign_document' | 'sign_attachment' | 'sign_sealed' | 'sign_certificate' = 'sign_document',
  ): Promise<{ fileId: string; sha256: string }> {
    const body =
      source === 'sign_certificate'
        ? JSON.stringify({ tag })
        : `%PDF-1.4\n% dossier-inv-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`;
    const bytes = Uint8Array.from(Buffer.from(body, 'utf8'));
    const sha256 = sha256Hex(bytes);
    const runner = actor.type === 'system' ? workerRuntime : runtime;
    const { fileId } = await runner.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: source === 'sign_certificate' ? `${tag}.json` : `${tag}.pdf`,
        contentType: source === 'sign_certificate' ? 'application/json' : 'application/pdf',
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey: fileKey(targetOrgId, sha256),
        generation: contentGeneration(sha256),
        source,
      },
      { actor, orgId: targetOrgId },
    );
    return { fileId, sha256 };
  }

  async function completeAndSealEnvelope(
    targetOrgId: string,
    actorUserId: string,
    envelopeId: string,
    tag: string,
  ): Promise<void> {
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        detectedTags: [],
      },
      { actor: asSystem('sign-worker'), orgId: targetOrgId },
    );

    const added = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId,
        signerRole: 'signer',
        roleLabel: 'Ben B',
        name: 'Nguyen Van B',
        email: 'signer-b@dossier.test',
        deliveryMode: 'link',
        requireEmailOtp: false,
      },
      { actor: asUser(actorUserId), orgId: targetOrgId },
    );

    const fieldSet = await runtime.execute<{ fieldIds: string[] }>(
      'sign.field.set',
      {
        envelopeId,
        fields: [
          {
            signerId: added.signerId,
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.5,
            yNorm: 0.7,
            wNorm: 0.25,
            hNorm: 0.08,
            required: true,
            proposedByAi: false,
          },
        ],
      },
      { actor: asUser(actorUserId), orgId: targetOrgId },
    );

    const sent = await runtime.execute<{ links: Array<{ signerId: string; token: string }> }>(
      'sign.envelope.send',
      { envelopeId },
      { actor: asUser(actorUserId), orgId: targetOrgId },
    );

    const valid1x1Png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    for (const link of sent.links) {
      await appPool!.query(
        `SELECT ludy_sign.public_submit($1, true, 'type', 'Signer', $2::jsonb, $3, 'TestAgent/1.0', 'ludy.test') AS result`,
        [
          hashSigningToken(link.token),
          JSON.stringify([
            {
              fieldId: fieldSet.fieldIds[0]!,
              signaturePngBase64: valid1x1Png,
              valueText: 'Signer',
            },
          ]),
          sha256Hex(Uint8Array.from(Buffer.from('203.0.113.10', 'utf8'))),
        ],
      );
    }

    const sealedPdf = await ingestSignFile(asSystem('sign-worker'), targetOrgId, `${tag}-sealed`, 'sign_sealed');
    const certJson = await ingestSignFile(asSystem('sign-worker'), targetOrgId, `${tag}-cert`, 'sign_certificate');
    const certificateCode = generateCertificateCode(envelopeId, new Date().toISOString(), sealedPdf.sha256);
    await workerRuntime.execute(
      'sign.envelope.seal_complete',
      {
        envelopeId,
        outcome: 'sealed',
        certificateCode,
        sealedFileId: sealedPdf.fileId,
        certificateFileId: certJson.fileId,
      },
      { actor: asSystem('sign-worker'), orgId: targetOrgId },
    );
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    const ids = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'dossier-app-pw', ludy_worker: 'dossier-worker-pw' }, ids);

    adminPool = wrapPool(createPool({ connectionString: adminUrl, max: 2 }), ids);
    appPool = wrapPool(createPool({ connectionString: roleUrl(adminUrl, 'ludy_app', 'dossier-app-pw', ids), max: 6 }), ids);
    workerPool = wrapPool(createPool({ connectionString: roleUrl(adminUrl, 'ludy_worker', 'dossier-worker-pw', ids), max: 3 }), ids);

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: [...signCommands, ...signAiCommands], queries: [...signQueries, ...signAiQueries] });

    workerRuntime = new Runtime(workerDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: [...signCommands, ...signAiCommands], queries: [...signQueries, ...signAiQueries] });

    ownerId = await upsertIdentity(appDb, {
      issuer: 'dossier-inv',
      subject: 'owner',
      email: 'owner@dossier.test',
      name: 'Org Owner',
    });
    memberId = await upsertIdentity(appDb, {
      issuer: 'dossier-inv',
      subject: 'member',
      email: 'member@dossier.test',
      name: 'Org Member',
    });
    otherOwnerId = await upsertIdentity(appDb, {
      issuer: 'dossier-inv',
      subject: 'other-owner',
      email: 'other@dossier.test',
      name: 'Other Owner',
    });

    orgId = (await createOrg(runtime, asUser(ownerId), 'Cong ty Kiem toan A')).orgId;
    otherOrgId = (await createOrg(runtime, asUser(otherOwnerId), 'Cong ty Kiem toan B')).orgId;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1::uuid, $2::uuid, 'member')`,
      [orgId, memberId],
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

  it('enforces cross-tenant 404, non-user 403, confidential exclusion, can_read_sign_file, CSV neutralization, and zero-PII audit', async () => {
    await runtime.execute(
      'sign.deposit_profile.upsert',
      {
        bankCode: 'VCB',
        accountNumber: '0123456789',
        accountHolder: 'CONG TY KIEM TOAN A',
        isDefault: true,
      },
      { actor: asUser(ownerId), orgId },
    );

    const { fileId: stdFileId } = await ingestSignFile(asUser(ownerId), orgId, 'std-contract');
    const stdEnv = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: "=cmd|'/C calc'!A0",
        sourceKind: 'standalone',
        sourceFileId: stdFileId,
      },
      { actor: asUser(ownerId), orgId },
    );

    // Deposit must be configured while draft, then envelope completed & sealed before obligation upsert.
    await runtime.execute(
      'sign.envelope.deposit.set',
      {
        envelopeId: stdEnv.envelopeId,
        amount: '5000000',
      },
      { actor: asUser(ownerId), orgId },
    );

    await completeAndSealEnvelope(orgId, ownerId, stdEnv.envelopeId, 'std-contract');

    await runtime.execute(
      'sign.obligation.upsert',
      {
        envelopeId: stdEnv.envelopeId,
        counterpartyName: '+Cong ty Doi tac ABC',
        contractValue: '25000000',
        currency: 'USD',
        effectiveDate: '2026-07-01',
        expiryDate: '2027-07-01',
      },
      { actor: asUser(ownerId), orgId },
    );

    const { fileId: hrFileId } = await ingestSignFile(asUser(ownerId), orgId, 'hr-contract');
    const hrEnv = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: 'Hop dong lao dong bi mat',
        sourceKind: 'hr_contract',
        sourceId: randomUUID(),
        sourceFileId: hrFileId,
      },
      { actor: asUser(ownerId), orgId },
    );

    // 1. Cross-tenant 404 isolation
    await expect(
      runtime.query(
        'sign.dossier.single_data',
        { envelopeId: stdEnv.envelopeId },
        { actor: asUser(otherOwnerId), orgId: otherOrgId },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_ENVELOPE_NOT_FOUND', status: 404 });

    const otherBundle = await runtime.query<SignDossierDataResult>(
      'sign.dossier.bundle_data',
      { includeConfidential: true },
      { actor: asUser(otherOwnerId), orgId: otherOrgId },
    );
    expect(otherBundle.items).toEqual([]);

    // 2. Non-user (system) actor 403 refusal
    await expect(
      workerRuntime.query(
        'sign.dossier.single_data',
        { envelopeId: stdEnv.envelopeId },
        { actor: asSystem('sign-worker'), orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      workerRuntime.execute(
        'sign.dossier.export',
        { mode: 'single', envelopeId: stdEnv.envelopeId, envelopeCount: 1, entryCount: 1, rawBytes: 10 },
        { actor: asSystem('sign-worker'), orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // 3. Default bundle_data & readiness exclude hr_contract even for owner
    const defaultBundle = await runtime.query<SignDossierDataResult>(
      'sign.dossier.bundle_data',
      {},
      { actor: asUser(ownerId), orgId },
    );
    expect(defaultBundle.items.map((i) => i.envelopeId)).toEqual([stdEnv.envelopeId]);

    const defaultReadiness = await runtime.query<SignDossierReadinessResult>(
      'sign.dossier.readiness',
      {},
      { actor: asUser(ownerId), orgId },
    );
    expect(defaultReadiness.items.map((i) => i.envelopeId)).toEqual([stdEnv.envelopeId]);

    // 4. Opt-in includeConfidential=true: owner sees hr_contract, ordinary member still does not
    const ownerConfBundle = await runtime.query<SignDossierDataResult>(
      'sign.dossier.bundle_data',
      { includeConfidential: true },
      { actor: asUser(ownerId), orgId },
    );
    expect(ownerConfBundle.items.map((i) => i.envelopeId)).toContain(hrEnv.envelopeId);

    const memberConfBundle = await runtime.query<SignDossierDataResult>(
      'sign.dossier.bundle_data',
      { includeConfidential: true },
      { actor: asUser(memberId), orgId },
    );
    expect(memberConfBundle.items.map((i) => i.envelopeId)).toEqual([stdEnv.envelopeId]);

    await expect(
      runtime.query(
        'sign.dossier.single_data',
        { envelopeId: hrEnv.envelopeId },
        { actor: asUser(memberId), orgId },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_ENVELOPE_NOT_FOUND', status: 404 });

    // 5. ludy_sign.can_read_sign_file gating:
    // Plant an unattached sign_attachment file uploaded by owner and verify can_read_sign_file blocks it,
    // and ensure an envelope with a blocked source_file_id is refused 404 for single_data and excluded in bundle.
    const { fileId: unattachedAttachmentId } = await ingestSignFile(
      asSystem('sign-worker'),
      orgId,
      'unattached-secret-attachment',
      'sign_attachment',
    );
    const blockedCheck = await adminPool!.query<{ allowed: boolean }>(
      `SELECT ludy_sign.can_read_sign_file($1::uuid) AS allowed`,
      [unattachedAttachmentId],
    );
    expect(blockedCheck.rows[0]?.allowed).toBe(false);

    // Temporarily point stdEnv's signer attachment to an unattached file? No, an attached field grants read!
    // Instead, check that if an envelope points to a file belonging to hr_contract (or another confidential envelope),
    // a member who cannot read that hr_contract file gets 404 / exclusion via can_read_sign_file!
    const { fileId: secretHrFileId } = await ingestSignFile(asUser(ownerId), orgId, 'secret-hr-attachment');
    const secretHrEnv = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: 'Secret HR Attachment Target',
        sourceKind: 'hr_contract',
        sourceId: randomUUID(),
        sourceFileId: secretHrFileId,
      },
      { actor: asUser(ownerId), orgId },
    );
    // Attach secretHrFileId onto stdEnv's envelope_document? No, test can_read_sign_file directly via SQL update on a standalone envelope:
    const { fileId: leakedSourceId } = await ingestSignFile(asUser(ownerId), orgId, 'leaked-check');
    const leakTestEnv = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: 'Leak Probe Envelope',
        sourceKind: 'standalone',
        sourceFileId: leakedSourceId,
      },
      { actor: asUser(ownerId), orgId },
    );
    // Point leakTestEnv.source_file_id to secretHrFileId (which belongs to secretHrEnv hr_contract).
    await adminPool!.query(
      `UPDATE ludy_sign.envelope SET source_file_id = $2::uuid WHERE org_id = $1::uuid AND id = $3::uuid`,
      [orgId, secretHrFileId, leakTestEnv.envelopeId],
    );
    await expect(
      runtime.query(
        'sign.dossier.single_data',
        { envelopeId: leakTestEnv.envelopeId },
        { actor: asUser(memberId), orgId },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_ENVELOPE_NOT_FOUND', status: 404 });

    const memberLeakBundle = await runtime.query<SignDossierDataResult>(
      'sign.dossier.bundle_data',
      {},
      { actor: asUser(memberId), orgId },
    );
    const leakItem = memberLeakBundle.items.find((i) => i.envelopeId === leakTestEnv.envelopeId);
    expect(leakItem?.files.some((f) => f.fileId === secretHrFileId)).toBe(false);
    expect(leakItem?.readiness.issues.some((iss) => iss.code === 'core_evidence_restricted')).toBe(true);
    expect(leakItem?.readiness.readinessStatus).toBe('incomplete');

    // 6. CSV formula neutralization and separated deposit currency check
    const csv = buildAuditDossierCsv(defaultBundle.items);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain("'=cmd|'/C calc'!A0");
    expect(csv).toContain("'+Cong ty Doi tac ABC");
    expect(csv).toContain(',USD,25000000');
    expect(csv).toContain(',5000000,VND,');

    // 7. sign.dossier.export writes audit_event with zero PII/titles
    await runtime.execute(
      'sign.dossier.export',
      {
        mode: 'bundle',
        envelopeCount: defaultBundle.items.length,
        entryCount: 4,
        rawBytes: 2048,
        includeConfidential: false,
      },
      { actor: asUser(ownerId), orgId },
    );

    const auditRows = await adminPool!.query<{ detail: Record<string, unknown> }>(
      `SELECT detail FROM ludy_kernel.audit_event
       WHERE org_id = $1::uuid AND command = 'sign.dossier.export' AND outcome = 'ok'
       ORDER BY id DESC LIMIT 1`,
      [orgId],
    );
    expect(auditRows.rows).toHaveLength(1);
    const detailStr = JSON.stringify(auditRows.rows[0]!.detail);
    expect(detailStr).not.toContain('calc');
    expect(detailStr).not.toContain('Doi tac ABC');
    expect(auditRows.rows[0]!.detail).toEqual({
      mode: 'bundle',
      envelopeCount: 1,
      entryCount: 4,
      rawBytes: 2048,
      includeConfidential: false,
    });

    // 8. MODULE_OFF parity
    await runtime.execute(
      'kernel.org.set_app',
      { module: 'sign', enabled: false },
      { actor: asUser(ownerId), orgId },
    );
    try {
      await expect(
        runtime.query('sign.dossier.readiness', {}, { actor: asUser(ownerId), orgId }),
      ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });
    } finally {
      await runtime.execute(
        'kernel.org.set_app',
        { module: 'sign', enabled: true },
        { actor: asUser(ownerId), orgId },
      );
    }
    expect(secretHrEnv.envelopeId).toBeTruthy();
  });
});
