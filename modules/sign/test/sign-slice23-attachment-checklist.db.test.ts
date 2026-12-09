// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Slice 23 (#7785, Refs #3318):
//   - sign.ai.attachment_checklist_source returns structured attachment slots, signer names,
//     uploaded attachment metadata (filename/size/sha256), and active kyc_check summary.
//   - Strict cross-tenant isolation (Org B gets 404).
//   - Strict confidential isolation for hr_contract (non-HR member gets 403) and meeting_minutes
//     (non-participant member gets 403 via assertCanAccessMeetingMinutesEnvelopeRow).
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
import { Runtime, contentGeneration, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import {
  signCommands,
  signManifest,
  signQueries,
  type SignAttachmentChecklistSource,
} from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('eSign Slice 23 sign.ai.attachment_checklist_source on PostgreSQL 17 (#7785)', () => {
  const dbName = `ludy_test_sign_att_chk_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function adminReplica(queryText: string, params: unknown[]) {
    const client = await adminPool!.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL session_replication_role = replica');
      await client.query(queryText, params);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function ingestPdf(actorUserId: string, orgId: string, tag: string) {
    const bytes = Uint8Array.from(
      Buffer.from(
        `%PDF-1.4\n% sign-s23-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`,
        'utf8',
      ),
    );
    const sha256 = sha256Hex(bytes);
    const storageKey = fileKey(orgId, sha256);
    const generation = contentGeneration(sha256);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${tag}.pdf`,
        contentType: 'application/pdf',
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey,
        generation,
        source: 'sign_document',
      },
      { actor: asUser(actorUserId), orgId },
    );
    return { fileId, sha256, storageKey, generation };
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 's23-app-pw', ludy_worker: 's23-worker-pw' });

    const login = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };
    adminPool = createPool({ connectionString: adminUrl, max: 3 });
    appPool = createPool({ connectionString: login('ludy_app', 's23-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: login('ludy_worker', 's23-worker-pw'), max: 3 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    workerRuntime = new Runtime(workerDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(appDb, {
      issuer: 's23',
      subject: 'ownerA',
      email: 'owner-a@example.com',
      name: 'Owner A',
    });
    memberA = await upsertIdentity(appDb, {
      issuer: 's23',
      subject: 'memberA',
      email: 'member-a@example.com',
      name: 'Member A',
    });
    ownerB = await upsertIdentity(appDb, {
      issuer: 's23',
      subject: 'ownerB',
      email: 'owner-b@example.com',
      name: 'Owner B',
    });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Org Sign S23 A')).orgId;
    orgB = (await createOrg(runtime, asUser(ownerB), 'Org Sign S23 B')).orgId;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1::uuid, $2::uuid, 'member')`,
      [orgA, memberA],
    );
  }, 120_000);

  afterAll(async () => {
    await workerPool?.end();
    await appPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const rootPool = createPool({ connectionString: ADMIN, max: 1 });
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootPool.end();
    }
  });

  it('returns attachment slots with signer names, uploaded metadata, and enforces cross-tenant isolation', async () => {
    const file = await ingestPdf(ownerA, orgA, `b2b-contract-${randomUUID()}`);
    const env = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: 'Hợp đồng B2B kiểm tra hồ sơ',
        routingMode: 'parallel',
        sourceKind: 'standalone',
        sourceFileId: file.fileId,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: env.envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        pages: [{ page: 1, text: 'Hop dong B2B' }],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );
    const signer = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: env.envelopeId,
        routingOrder: 1,
        signerRole: 'signer',
        roleLabel: 'Bên B',
        name: 'Tran Thi B',
        email: 'signer-b@example.com',
        deliveryMode: 'link',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    await runtime.execute(
      'sign.field.set',
      {
        envelopeId: env.envelopeId,
        fields: [
          {
            signerId: signer.signerId,
            fieldType: 'attachment',
            pageNumber: 1,
            xNorm: 0.68,
            yNorm: 0.1,
            wNorm: 0.26,
            hNorm: 0.06,
            label: 'CCCD mặt trước',
            required: true,
          },
          {
            signerId: signer.signerId,
            fieldType: 'attachment',
            pageNumber: 1,
            xNorm: 0.68,
            yNorm: 0.18,
            wNorm: 0.26,
            hNorm: 0.06,
            label: 'CCCD mặt sau',
            required: true,
          },
          {
            signerId: signer.signerId,
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.7,
            wNorm: 0.24,
            hNorm: 0.08,
            label: 'Chữ ký',
            required: true,
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const attBytes = Uint8Array.from(Buffer.from('front-cccd-bytes-slice23', 'utf8'));
    const attSha = sha256Hex(attBytes);
    const { fileId: attFileId } = await workerRuntime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: 'cccd-mat-truoc.jpg',
        contentType: 'image/jpeg',
        sizeBytes: 24576,
        sha256: attSha,
        storageKey: fileKey(orgA, attSha),
        generation: contentGeneration(attSha),
        source: 'sign_attachment',
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );
    await adminPool!.query(
      `UPDATE ludy_sign.field
       SET attachment_file_id = $1::uuid,
           attachment_filename = 'cccd-mat-truoc.jpg',
           attachment_content_type = 'image/jpeg',
           attachment_size_bytes = 24576,
           attachment_sha256 = $2
       WHERE org_id = $3::uuid AND envelope_id = $4::uuid AND label = 'CCCD mặt trước'`,
      [attFileId, attSha, orgA, env.envelopeId],
    );

    const source = await runtime.query<SignAttachmentChecklistSource>(
      'sign.ai.attachment_checklist_source',
      { envelopeId: env.envelopeId },
      { actor: asUser(ownerA), orgId: orgA },
    );

    expect(source.envelopeId).toBe(env.envelopeId);
    expect(source.slots).toHaveLength(2);
    expect(source.slots[0]).toMatchObject({
      label: 'CCCD mặt trước',
      required: true,
      signerName: 'Tran Thi B',
      attachmentFileId: attFileId,
      attachmentFilename: 'cccd-mat-truoc.jpg',
      attachmentSizeBytes: 24576,
      attachmentSha256: attSha,
    });
    expect(source.slots[1]).toMatchObject({
      label: 'CCCD mặt sau',
      required: true,
      signerName: 'Tran Thi B',
      attachmentFileId: null,
    });

    // Cross-tenant isolation: Org B owner cannot read Org A's envelope checklist.
    await expect(
      runtime.query<SignAttachmentChecklistSource>(
        'sign.ai.attachment_checklist_source',
        { envelopeId: env.envelopeId },
        { actor: asUser(ownerB), orgId: orgB },
      ),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('enforces confidential isolation on hr_contract and meeting_minutes envelopes', async () => {
    const hrFile = await ingestPdf(ownerA, orgA, `hr-confidential-${randomUUID()}`);
    const hrEnv = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: 'Hợp đồng lao động bảo mật',
        routingMode: 'parallel',
        sourceKind: 'hr_contract',
        sourceId: randomUUID(),
        sourceFileId: hrFile.fileId,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // Owner can read HR envelope checklist source.
    const ownerView = await runtime.query<SignAttachmentChecklistSource>(
      'sign.ai.attachment_checklist_source',
      { envelopeId: hrEnv.envelopeId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(ownerView.envelopeId).toBe(hrEnv.envelopeId);

    // Ordinary non-HR member MUST be blocked with 404 (hides confidential envelope existence).
    await expect(
      runtime.query<SignAttachmentChecklistSource>(
        'sign.ai.attachment_checklist_source',
        { envelopeId: hrEnv.envelopeId },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // Confidential meeting_minutes envelope created by ownerA with restricted meeting sourceId.
    const mmFile = await ingestPdf(ownerA, orgA, `meeting-minutes-${randomUUID()}`);
    const mmEnv = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: 'Biên bản họp bảo mật',
        routingMode: 'parallel',
        sourceKind: 'standalone',
        sourceFileId: mmFile.fileId,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await adminReplica(
      `UPDATE ludy_sign.envelope
       SET source_kind = 'meeting_minutes', source_id = $1::uuid, source_revision = 'legacy', retained_org_visible = false
       WHERE org_id = $2::uuid AND id = $3::uuid`,
      [randomUUID(), orgA, mmEnv.envelopeId],
    );

    await expect(
      runtime.query<SignAttachmentChecklistSource>(
        'sign.ai.attachment_checklist_source',
        { envelopeId: mmEnv.envelopeId },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 404 });
  });
});
