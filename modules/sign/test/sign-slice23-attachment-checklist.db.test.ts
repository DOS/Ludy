// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Slice 23 (#7785, Refs #3318):
//   - sign.ai.attachment_checklist_source returns structured attachment slots, signer names,
//     uploaded attachment metadata (filename/size/sha256), and active kyc_check summary.
//   - Strict cross-tenant isolation (Org B gets 404).
//   - Strict confidential isolation for hr_contract (non-HR member gets 403) and meeting_minutes
//     (non-participant member gets 403 via assertCanAccessMeetingMinutesEnvelopeRow).
import { createHash, randomUUID } from 'node:crypto';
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
import { Runtime } from '@ludy/kernel-runtime';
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
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let memberA = '';
  let ownerB = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asSystem = (job: string) => ({ type: 'system' as const, job });

  async function adminExec(queryText: string, params: unknown[] = []) {
    if (!adminPool) throw new Error('adminPool not initialized');
    return adminPool.query(queryText, params);
  }

  async function ingestPdf(actorUserId: string, orgId: string, name: string) {
    const sha = createHash('sha256').update(`${name}-${randomUUID()}`).digest('hex');
    return runtime.execute<{ fileId: string }>(
      'file.ingest',
      {
        purpose: 'sign_source_pdf',
        filename: `${name}.pdf`,
        contentType: 'application/pdf',
        sizeBytes: 4096,
        sha256: sha,
        storageKey: `${orgId}/sign/src/${randomUUID()}.pdf`,
      },
      { actor: asUser(actorUserId), orgId },
    );
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const base = new URL(ADMIN);
    const rootPool = createPool(ADMIN);
    await rootPool.query(`CREATE DATABASE "${dbName}"`);
    await rootPool.end();

    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    adminPool = createPool(adminUrl);
    await migrate(adminPool, MIGRATIONS);
    const appPw = 'test_app_pw_slice23';
    await setRolePasswords(adminPool, { ludy_app: appPw, ludy_worker: appPw });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = appPw;
    appPool = createPool(appUrl.toString());

    const db = createDb(appPool);
    runtime = new Runtime({
      db,
      manifests: [kernelManifest, signManifest],
      commands: [...kernelCommands, ...signCommands],
      queries: [...kernelQueries, ...signQueries],
      role: 'ludy_app',
    });

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = appPw;
    const workerPool = createPool(workerUrl.toString());
    workerRuntime = new Runtime({
      db: createDb(workerPool),
      manifests: [kernelManifest, signManifest],
      commands: [...kernelCommands, ...signCommands],
      queries: [...kernelQueries, ...signQueries],
      role: 'ludy_worker',
    });

    const idOwnerA = await upsertIdentity(db, {
      provider: 'password',
      subject: `owner-a-${randomUUID()}`,
      email: 'owner-a@example.com',
      displayName: 'Owner A',
    });
    const idMemberA = await upsertIdentity(db, {
      provider: 'password',
      subject: `member-a-${randomUUID()}`,
      email: 'member-a@example.com',
      displayName: 'Member A',
    });
    const idOwnerB = await upsertIdentity(db, {
      provider: 'password',
      subject: `owner-b-${randomUUID()}`,
      email: 'owner-b@example.com',
      displayName: 'Owner B',
    });
    ownerA = idOwnerA.userId;
    memberA = idMemberA.userId;
    ownerB = idOwnerB.userId;

    const createdA = await createOrg(db, {
      name: 'Org A Slice 23',
      slug: `org-a-s23-${Date.now()}`,
      ownerUserId: ownerA,
    });
    const createdB = await createOrg(db, {
      name: 'Org B Slice 23',
      slug: `org-b-s23-${Date.now()}`,
      ownerUserId: ownerB,
    });
    orgA = createdA.orgId;
    orgB = createdB.orgId;

    await adminExec(
      `INSERT INTO ludy_kernel.membership (org_id, user_id, role, status) VALUES ($1, $2, 'member', 'active')`,
      [orgA, memberA],
    );
    await adminExec(
      `INSERT INTO ludy_kernel.org_app (org_id, app_id, enabled) VALUES ($1, 'sign', true), ($2, 'sign', true)
       ON CONFLICT (org_id, app_id) DO UPDATE SET enabled = true`,
      [orgA, orgB],
    );
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const rootPool = createPool(ADMIN);
      await rootPool.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [dbName],
      );
      await rootPool.query(`DROP DATABASE IF EXISTS "${dbName}"`);
      await rootPool.end();
    }
  });

  it('returns attachment slots with signer names, uploaded metadata, and enforces cross-tenant isolation', async () => {
    const file = await ingestPdf(ownerA, orgA, 'b2b-contract');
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

    const setRes = await runtime.execute<{ fieldIds: string[] }>(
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

    const attFileId = randomUUID();
    const attSha = createHash('sha256').update('front-cccd-bytes').digest('hex');
    await adminExec(
      `UPDATE ludy_sign.field
       SET attachment_file_id = $1,
           attachment_filename = 'cccd-mat-truoc.jpg',
           attachment_content_type = 'image/jpeg',
           attachment_size_bytes = 24576,
           attachment_sha256 = $2
       WHERE org_id = $3 AND id = $4`,
      [attFileId, attSha, orgA, setRes.fieldIds[0]],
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
    const hrFile = await ingestPdf(ownerA, orgA, 'hr-confidential');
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

    // Ordinary non-HR member MUST be blocked with 403.
    await expect(
      runtime.query<SignAttachmentChecklistSource>(
        'sign.ai.attachment_checklist_source',
        { envelopeId: hrEnv.envelopeId },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Confidential meeting_minutes envelope created by ownerA with non-existent/restricted meeting sourceId.
    const mmFile = await ingestPdf(ownerA, orgA, 'meeting-minutes');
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
    await adminExec(
      `UPDATE ludy_sign.envelope
       SET source_kind = 'meeting_minutes', source_id = $1, retained_org_visible = false
       WHERE org_id = $2 AND id = $3`,
      [randomUUID(), orgA, mmEnv.envelopeId],
    );

    await expect(
      runtime.query<SignAttachmentChecklistSource>(
        'sign.ai.attachment_checklist_source',
        { envelopeId: mmEnv.envelopeId },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
});
