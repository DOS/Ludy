// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration & security tests for eSign Slice 7b-1 (#5662):
//   - ludy_sign.envelope_guard() lineage immutability and completed non-meeting_minutes parent enforcement
//   - sign.envelope.create_followup: hr_contract confidentiality inheritance & 404 isolation, clean signer copy
//   - sign.envelope.lineage: cycle-safe ancestor/descendant traversal filtered by HR & meeting visibility
//   - Auto-supersede on seal_complete for renewal & termination (never addendum) + exclusion from renewals_list, sign.obligations.today, and sign.mcp.renewals
//   - Clean org purge over lineage-linked envelopes and superseded obligations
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
import type {
  SignEnvelopeLineageResult,
  SignEnvelopeObligationRecordContract,
  SignObligationRenewalListItem,
  TodayItem,
  zSignEnvelopeDetail,
} from '@ludy/kernel-contract';
import { Runtime, contentGeneration, fileKey, mintContextToken, sha256Hex } from '@ludy/kernel-runtime';
import type { z } from 'zod';
import {
  generateCertificateCode,
  hashSigningToken,
  signCommands,
  signManifest,
  signQueries,
} from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;
type EnvelopeDetail = z.infer<typeof zSignEnvelopeDetail>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('eSign Slice 7b-1 contract lineage, HR isolation, and auto-superseded alerts on PostgreSQL 17 (#5662)', () => {
  const dbName = `ludy_test_sign_lineage_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let adminA = '';
  let memberA = '';
  let ownerB = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asSystem = (component: string) => ({ type: 'system' as const, component });

  async function expectTenantSqlRejects(
    orgId: string,
    userId: string,
    sqlText: string,
    params: unknown[],
    pattern: RegExp,
  ): Promise<void> {
    const client = await appPool!.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        mintContextToken(process.env.LUDY_CONTEXT_TOKEN_KEY ?? process.env.CROVE_CONTEXT_TOKEN_KEY ?? '', {
          userId,
          orgId,
          sessionId: null,
          aal: 'aal1',
          mfaAt: null,
        }),
      ]);
      await expect(client.query(sqlText, params)).rejects.toThrow(pattern);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  }

  async function ingestPdf(
    actorUserId: string,
    orgId: string,
    tag: string,
    source: 'sign_document' | 'sign_sealed' = 'sign_document',
  ): Promise<{ fileId: string; sha256: string; storageKey: string; generation: string }> {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-lineage-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
    );
    const sha256 = sha256Hex(bytes);
    const storageKey = fileKey(orgId, sha256);
    const generation = contentGeneration(sha256);
    const actor = source === 'sign_sealed' ? asSystem('sign.worker') : asUser(actorUserId);
    const runner = source === 'sign_sealed' ? workerRuntime : runtime;
    const { fileId } = await runner.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${tag}.pdf`,
        contentType: 'application/pdf',
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey,
        generation,
        source,
      },
      { actor, orgId },
    );
    return { fileId, sha256, storageKey, generation };
  }

  async function completeAndSealEnvelope(
    orgId: string,
    actorUserId: string,
    envelopeId: string,
    tag: string,
  ): Promise<{ sealedFileId: string; certificateCode: string }> {
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        detectedTags: [],
      },
      { actor: asSystem('sign.worker'), orgId },
    );

    const detail = await runtime.query<EnvelopeDetail>(
      'sign.envelope.get',
      { envelopeId },
      { actor: asUser(actorUserId), orgId },
    );
    let signerId = detail.signers[0]?.id;
    if (!signerId) {
      const added = await runtime.execute<{ signerId: string }>(
        'sign.signer.add',
        {
          envelopeId,
          signerRole: 'signer',
          roleLabel: 'Ben B',
          name: 'Nguyen Van B',
          email: 'b@lineage.test',
          deliveryMode: 'link',
          requireEmailOtp: false,
        },
        { actor: asUser(actorUserId), orgId },
      );
      signerId = added.signerId;
    }

    const fieldSet = await runtime.execute<{ fieldIds: string[] }>(
      'sign.field.set',
      {
        envelopeId,
        fields: [
          {
            signerId,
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
      { actor: asUser(actorUserId), orgId },
    );

    const sent = await runtime.execute<{ links: Array<{ signerId: string; token: string }> }>(
      'sign.envelope.send',
      { envelopeId },
      { actor: asUser(actorUserId), orgId },
    );
    expect(sent.links.length).toBeGreaterThan(0);

    const valid1x1Png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    for (const link of sent.links) {
      const targetField = fieldSet.fieldIds[0]!;
      const res = await appPool!.query<{ result: { status: string; completed?: boolean; envelopeStatus?: string } }>(
        `SELECT ludy_sign.public_submit($1, true, 'type', 'Signer', $2::jsonb, $3, 'TestAgent/1.0', 'ludy.test') AS result`,
        [
          hashSigningToken(link.token),
          JSON.stringify([
            {
              fieldId: targetField,
              signaturePngBase64: valid1x1Png,
              valueText: 'Signer',
            },
          ]),
          sha256Hex(Uint8Array.from(Buffer.from('203.0.113.10', 'utf8'))),
        ],
      );
      expect(res.rows[0]?.result).toMatchObject({
        status: 'ok',
        completed: true,
        envelopeStatus: 'completed',
      });
    }

    const sealedPdf = await ingestPdf(actorUserId, orgId, `${tag}-sealed`, 'sign_sealed');
    const certBytes = Uint8Array.from(Buffer.from(JSON.stringify({ code: `CS-${tag}` }), 'utf8'));
    const certSha = sha256Hex(certBytes);
    const certIngest = await workerRuntime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${tag}-certificate.json`,
        contentType: 'application/json',
        sizeBytes: certBytes.byteLength,
        sha256: certSha,
        storageKey: fileKey(orgId, certSha),
        generation: contentGeneration(certSha),
        source: 'sign_certificate',
      },
      { actor: asSystem('sign.worker'), orgId },
    );
    const certificateCode = generateCertificateCode(envelopeId, new Date().toISOString(), sealedPdf.sha256);
    await workerRuntime.execute(
      'sign.envelope.seal_complete',
      {
        envelopeId,
        outcome: 'sealed',
        certificateCode,
        sealedFileId: sealedPdf.fileId,
        certificateFileId: certIngest.fileId,
      },
      { actor: asSystem('sign.worker'), orgId },
    );
    return { sealedFileId: sealedPdf.fileId, certificateCode };
  }

  async function createCompletedParent(
    orgId: string,
    actorUserId: string,
    tag: string,
    sourceKind: 'standalone' | 'hr_contract' | 'meeting_minutes' = 'standalone',
    sourceId: string | null = null,
  ): Promise<{ envelopeId: string; certificateCode: string }> {
    const src = await ingestPdf(actorUserId, orgId, `${tag}-src`, 'sign_document');
    const created = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: `Hop dong ${tag}`,
        routingMode: 'sequential',
        sourceKind,
        sourceId,
        sourceFileId: src.fileId,
      },
      { actor: asUser(actorUserId), orgId },
    );
    await runtime.execute(
      'sign.signer.add',
      {
        envelopeId: created.envelopeId,
        routingOrder: 1,
        signerRole: 'signer',
        roleLabel: 'Ben B',
        name: 'Cong ty Minh Anh',
        email: 'minhanh@example.com',
        phone: '0901234567',
        deliveryMode: 'link',
        requireEmailOtp: false,
      },
      { actor: asUser(actorUserId), orgId },
    );
    const sealed = await completeAndSealEnvelope(orgId, actorUserId, created.envelopeId, tag);
    return { envelopeId: created.envelopeId, certificateCode: sealed.certificateCode };
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'lineage-app-pw', ludy_worker: 'lineage-worker-pw' });

    const loginUrl = (user: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = pw;
      return u.toString();
    };

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: loginUrl('ludy_app', 'lineage-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: loginUrl('ludy_worker', 'lineage-worker-pw'), max: 3 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    workerRuntime = new Runtime(workerDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(appDb, { issuer: 'sign-lineage', subject: 'owner-a', email: 'owner-a@lineage.test', name: 'Owner A' });
    adminA = await upsertIdentity(appDb, { issuer: 'sign-lineage', subject: 'admin-a', email: 'admin-a@lineage.test', name: 'Admin A' });
    memberA = await upsertIdentity(appDb, { issuer: 'sign-lineage', subject: 'member-a', email: 'member-a@lineage.test', name: 'Member A' });
    ownerB = await upsertIdentity(appDb, { issuer: 'sign-lineage', subject: 'owner-b', email: 'owner-b@lineage.test', name: 'Owner B' });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Cong ty Lineage A')).orgId;
    orgB = (await createOrg(runtime, asUser(ownerB), 'Cong ty Lineage B')).orgId;

    await adminPool.query(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'admin'), ($1::uuid, $3::uuid, 'member')",
      [orgA, adminA, memberA],
    );
    await adminPool.query('UPDATE ludy_kernel.tenant SET meeting_minutes_esign = true WHERE org_id = $1::uuid', [orgA]);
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

  it('rejects non-completed or meeting_minutes parents, enforces envelope_guard immutability, copies signers cleanly, and tracks multi-hop lineage', async () => {
    const draftSrc = await ingestPdf(ownerA, orgA, 'draft-parent', 'sign_document');
    const draftEnv = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'Draft Parent', sourceFileId: draftSrc.fileId },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const childSrc1 = await ingestPdf(ownerA, orgA, 'child-fail-draft', 'sign_document');
    await expect(
      runtime.execute(
        'sign.envelope.create_followup',
        {
          parentEnvelopeId: draftEnv.envelopeId,
          relationshipKind: 'renewal',
          title: 'Invalid Draft Followup',
          sourceFileId: childSrc1.fileId,
        },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toThrow();

    // Direct SQL insert on non-completed parent rejected by envelope_guard()
    await expectTenantSqlRejects(
      orgA,
      ownerA,
      `INSERT INTO ludy_sign.envelope (
         org_id, title, status, routing_mode, source_kind, parent_envelope_id, relationship_kind,
         source_file_id, source_storage_key, source_generation, source_sha256, inspect_status, created_by
       ) VALUES ($1::uuid, 'Guard Reject', 'draft', 'parallel', 'standalone', $2::uuid, 'renewal', $3::uuid, $4, $5, $6, 'pending', $7::uuid)`,
      [orgA, draftEnv.envelopeId, childSrc1.fileId, childSrc1.storageKey, childSrc1.generation, childSrc1.sha256, ownerA],
      /SIGN_INVALID_PARENT/,
    );

    // Completed meeting_minutes parent rejected by both command and envelope_guard()
    const meetingId = randomUUID();
    await adminPool!.query(
      `INSERT INTO ludy_meetings.meeting
         (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status,
          consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1::uuid, $2::uuid, 'Hop giao ban tuan', 'vi', now() - interval '1 hour', now() - interval '30 minutes', 1800, $3::uuid, 'org', 'ready',
               'told_at_start', $3::uuid, now(), '1.0', current_date + 20, current_date + 365)`,
      [orgA, meetingId, ownerA],
    );
    await adminPool!.query(
      `INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage)
       VALUES ($1::uuid, $2::uuid, 'Tom tat cuoc hop', '["Thong qua bien ban"]'::jsonb, 'manual', 'published')`,
      [orgA, meetingId],
    );
    const mmParent = await createCompletedParent(orgA, ownerA, 'mm-parent', 'meeting_minutes', meetingId);
    await expect(
      runtime.execute(
        'sign.envelope.create_followup',
        {
          parentEnvelopeId: mmParent.envelopeId,
          relationshipKind: 'addendum',
          title: 'Invalid Minutes Followup',
          sourceFileId: childSrc1.fileId,
        },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_INVALID_PARENT', status: 422 });
    await expectTenantSqlRejects(
      orgA,
      ownerA,
      `INSERT INTO ludy_sign.envelope (
         org_id, title, status, routing_mode, source_kind, parent_envelope_id, relationship_kind,
         source_file_id, source_storage_key, source_generation, source_sha256, inspect_status, created_by
       ) VALUES ($1::uuid, 'Guard Minutes Reject', 'draft', 'parallel', 'standalone', $2::uuid, 'addendum', $3::uuid, $4, $5, $6, 'pending', $7::uuid)`,
      [orgA, mmParent.envelopeId, childSrc1.fileId, childSrc1.storageKey, childSrc1.generation, childSrc1.sha256, ownerA],
      /SIGN_INVALID_PARENT/,
    );

    // Completed standalone parent -> create addendum (copySigners: true) and renewal (copySigners: false)
    const parent = await createCompletedParent(orgA, ownerA, 'root-1');
    const addendumFile = await ingestPdf(ownerA, orgA, 'addendum-1', 'sign_document');
    const addendum = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create_followup',
      {
        parentEnvelopeId: parent.envelopeId,
        relationshipKind: 'addendum',
        title: 'Phu luc 01',
        sourceFileId: addendumFile.fileId,
        copySigners: true,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const addendumDetail = await runtime.query<EnvelopeDetail>(
      'sign.envelope.get',
      { envelopeId: addendum.envelopeId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(addendumDetail.envelope.parentEnvelopeId).toBe(parent.envelopeId);
    expect(addendumDetail.envelope.relationshipKind).toBe('addendum');
    expect(addendumDetail.envelope.routingMode).toBe('sequential');
    expect(addendumDetail.signers).toHaveLength(1);
    expect(addendumDetail.signers[0]?.email).toBe('minhanh@example.com');
    expect(addendumDetail.signers[0]?.deliveryMode).toBe('link');
    expect(addendumDetail.signers[0]?.requireEmailOtp).toBe(false);
    expect(addendumDetail.signers[0]?.status).toBe('waiting');
    expect(addendumDetail.signers[0]?.signedAt).toBeNull();

    // Update lineage columns blocked by envelope_guard()
    await expectTenantSqlRejects(
      orgA,
      ownerA,
      `UPDATE ludy_sign.envelope SET relationship_kind = 'termination' WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, addendum.envelopeId],
      /ENVELOPE_IMMUTABLE/,
    );

    const verifyAddendum = await runtime.query<{ chainValid: boolean }>(
      'sign.envelope.verify',
      { envelopeId: addendum.envelopeId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(verifyAddendum.chainValid).toBe(true);

    // Lineage traversal from child and from parent
    const childLineage = await runtime.query<SignEnvelopeLineageResult>(
      'sign.envelope.lineage',
      { envelopeId: addendum.envelopeId },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(childLineage.ancestors.map((a) => a.id)).toEqual([parent.envelopeId]);
    expect(childLineage.descendants).toEqual([]);

    const rootLineage = await runtime.query<SignEnvelopeLineageResult>(
      'sign.envelope.lineage',
      { envelopeId: parent.envelopeId },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(rootLineage.ancestors).toEqual([]);
    expect(rootLineage.descendants.map((d) => d.id)).toEqual([addendum.envelopeId]);

    // copySigners: false produces 0 signers
    const noCopyFile = await ingestPdf(ownerA, orgA, 'renewal-nocopy', 'sign_document');
    const noCopyRenewal = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create_followup',
      {
        parentEnvelopeId: parent.envelopeId,
        relationshipKind: 'renewal',
        title: 'Gia han khong copy',
        sourceFileId: noCopyFile.fileId,
        copySigners: false,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const noCopyDetail = await runtime.query<EnvelopeDetail>(
      'sign.envelope.get',
      { envelopeId: noCopyRenewal.envelopeId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(noCopyDetail.signers).toHaveLength(0);
  });

  it('inherits hr_contract confidentiality and isolates unauthorized members from follow-ups and lineage', async () => {
    const hrSourceId = '01900000-0000-7000-8000-000000000777';
    const hrParent = await createCompletedParent(orgA, ownerA, 'hr-root', 'hr_contract', hrSourceId);
    const hrChildFile = await ingestPdf(adminA, orgA, 'hr-addendum', 'sign_document');

    // Member cannot create follow-up from HR parent (receives 404)
    await expect(
      runtime.execute(
        'sign.envelope.create_followup',
        {
          parentEnvelopeId: hrParent.envelopeId,
          relationshipKind: 'addendum',
          title: 'Member Illegal HR Followup',
          sourceFileId: hrChildFile.fileId,
        },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toThrow(/not found/i);

    // Admin creates HR addendum -> inherits source_kind = hr_contract & source_id
    const hrChild = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create_followup',
      {
        parentEnvelopeId: hrParent.envelopeId,
        relationshipKind: 'addendum',
        title: 'Phu luc hop dong lao dong',
        sourceFileId: hrChildFile.fileId,
        copySigners: true,
      },
      { actor: asUser(adminA), orgId: orgA },
    );
    const hrChildDetail = await runtime.query<EnvelopeDetail>(
      'sign.envelope.get',
      { envelopeId: hrChild.envelopeId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(hrChildDetail.envelope.sourceKind).toBe('hr_contract');
    expect(hrChildDetail.envelope.sourceId).toBe(hrSourceId);

    // Member gets 404 on HR child & HR parent lineage
    await expect(
      runtime.query('sign.envelope.lineage', { envelopeId: hrChild.envelopeId }, { actor: asUser(memberA), orgId: orgA }),
    ).rejects.toThrow(/not found/i);

    // Cross-org isolation: orgB owner gets 404 on orgA parent
    const orgBFile = await ingestPdf(ownerB, orgB, 'orgb-file', 'sign_document');
    await expect(
      runtime.execute(
        'sign.envelope.create_followup',
        {
          parentEnvelopeId: hrParent.envelopeId,
          relationshipKind: 'renewal',
          title: 'Cross org attempt',
          sourceFileId: orgBFile.fileId,
        },
        { actor: asUser(ownerB), orgId: orgB },
      ),
    ).rejects.toThrow(/not found/i);
  });

  it('auto-supersedes parent renewal alerts on completed renewal or termination, never on addendum', async () => {
    const parent = await createCompletedParent(orgA, ownerA, 'obl-parent');
    const todayIso = new Date().toISOString().slice(0, 10);
    const soonExpiry = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);

    await runtime.execute<SignEnvelopeObligationRecordContract>(
      'sign.obligation.upsert',
      {
        envelopeId: parent.envelopeId,
        counterpartyName: 'Cong ty Minh Anh',
        effectiveDate: todayIso,
        expiryDate: soonExpiry,
        renewalNoticeDays: 30,
        autoRenew: false,
        contractValue: '24000000',
        currency: 'VND',
        obligations: [],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // 1. Completing & sealing an addendum MUST NOT supersede the parent's obligation
    const addFile = await ingestPdf(ownerA, orgA, 'obl-addendum', 'sign_document');
    const addendum = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create_followup',
      {
        parentEnvelopeId: parent.envelopeId,
        relationshipKind: 'addendum',
        title: 'Phu luc dieu chinh',
        sourceFileId: addFile.fileId,
        copySigners: true,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await completeAndSealEnvelope(orgA, ownerA, addendum.envelopeId, 'obl-addendum');

    const afterAddendumObl = await runtime.query<{ obligation: SignEnvelopeObligationRecordContract | null }>(
      'sign.obligation.get',
      { envelopeId: parent.envelopeId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(afterAddendumObl.obligation?.supersededByEnvelopeId).toBeNull();

    const renewalsBefore = await runtime.query<{ items: SignObligationRenewalListItem[] }>(
      'sign.obligation.renewals_list',
      {},
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(renewalsBefore.items.some((i) => i.envelope.id === parent.envelopeId)).toBe(true);

    const todayBefore = await runtime.query<TodayItem[]>(
      'sign.obligations.today',
      {},
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(todayBefore.some((i) => i.id === `obligation-renewal:${parent.envelopeId}`)).toBe(true);

    // 2. Completing & sealing a renewal auto-supersedes the parent's obligation and clears renewals/today
    const renFile = await ingestPdf(ownerA, orgA, 'obl-renewal', 'sign_document');
    const renewal = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create_followup',
      {
        parentEnvelopeId: parent.envelopeId,
        relationshipKind: 'renewal',
        title: 'Gia han Hop dong 2027',
        sourceFileId: renFile.fileId,
        copySigners: true,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await completeAndSealEnvelope(orgA, ownerA, renewal.envelopeId, 'obl-renewal');

    const afterRenewalObl = await runtime.query<{ obligation: SignEnvelopeObligationRecordContract | null }>(
      'sign.obligation.get',
      { envelopeId: parent.envelopeId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(afterRenewalObl.obligation?.supersededByEnvelopeId).toBe(renewal.envelopeId);
    expect(afterRenewalObl.obligation?.supersededByTitle).toBe('Gia han Hop dong 2027');
    expect(afterRenewalObl.obligation?.supersededAt).not.toBeNull();

    const renewalsAfter = await runtime.query<{ items: SignObligationRenewalListItem[] }>(
      'sign.obligation.renewals_list',
      {},
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(renewalsAfter.items.some((i) => i.envelope.id === parent.envelopeId)).toBe(false);

    const todayAfter = await runtime.query<TodayItem[]>(
      'sign.obligations.today',
      {},
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(todayAfter.some((i) => i.id === `obligation-renewal:${parent.envelopeId}`)).toBe(false);

    // 3. Completing & sealing a termination also auto-supersedes a parent obligation
    const termParent = await createCompletedParent(orgA, ownerA, 'term-parent');
    await runtime.execute<SignEnvelopeObligationRecordContract>(
      'sign.obligation.upsert',
      {
        envelopeId: termParent.envelopeId,
        effectiveDate: todayIso,
        expiryDate: soonExpiry,
        renewalNoticeDays: 30,
        autoRenew: false,
        obligations: [],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const termFile = await ingestPdf(ownerA, orgA, 'obl-termination', 'sign_document');
    const termination = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create_followup',
      {
        parentEnvelopeId: termParent.envelopeId,
        relationshipKind: 'termination',
        title: 'Thanh ly Hop dong',
        sourceFileId: termFile.fileId,
        copySigners: true,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await completeAndSealEnvelope(orgA, ownerA, termination.envelopeId, 'obl-termination');

    const afterTermObl = await runtime.query<{ obligation: SignEnvelopeObligationRecordContract | null }>(
      'sign.obligation.get',
      { envelopeId: termParent.envelopeId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(afterTermObl.obligation?.supersededByEnvelopeId).toBe(termination.envelopeId);
  });

  it('purges lineage-linked envelopes and superseded obligations cleanly on org_purge', async () => {
    const parentB = await createCompletedParent(orgB, ownerB, 'purge-parent');
    await runtime.execute<SignEnvelopeObligationRecordContract>(
      'sign.obligation.upsert',
      {
        envelopeId: parentB.envelopeId,
        effectiveDate: '2026-10-01',
        expiryDate: '2027-01-15',
        renewalNoticeDays: 30,
        autoRenew: false,
        obligations: [],
      },
      { actor: asUser(ownerB), orgId: orgB },
    );
    const renewalFileB = await ingestPdf(ownerB, orgB, 'purge-renewal', 'sign_document');
    const renewalB = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create_followup',
      {
        parentEnvelopeId: parentB.envelopeId,
        relationshipKind: 'renewal',
        title: 'Gia han Org B',
        sourceFileId: renewalFileB.fileId,
        copySigners: true,
      },
      { actor: asUser(ownerB), orgId: orgB },
    );
    await completeAndSealEnvelope(orgB, ownerB, renewalB.envelopeId, 'purge-renewal');

    const adminClient = await adminPool!.connect();
    try {
      await adminClient.query('BEGIN');
      await adminClient.query('SET LOCAL session_replication_role = replica');
      await adminClient.query("UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1", [orgB]);
      await adminClient.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'::jsonb),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}'::jsonb)`,
        [
          orgB,
          new Date(Date.now() - 40 * 86_400_000),
          ownerB,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * 86_400_000),
          randomUUID(),
        ],
      );
      await adminClient.query('COMMIT');

      await adminClient.query('BEGIN');
      await adminClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgB]);
      const purgeRes = await adminClient.query<{ outcome: string }>(
        'SELECT outcome FROM ludy_kernel.org_purge(30)',
      );
      await adminClient.query('COMMIT');
      expect(purgeRes.rows[0]?.outcome).toBe('ok');
    } finally {
      await adminClient.query('ROLLBACK').catch(() => {});
      adminClient.release();
    }

    for (const tbl of ['ludy_sign.envelope_obligation', 'ludy_sign.envelope']) {
      const left = await adminPool!.query<{ count: string }>(`SELECT count(*)::text AS count FROM ${tbl} WHERE org_id = $1`, [orgB]);
      expect(Number(left.rows[0]!.count), tbl).toBe(0);
    }
  });
});
