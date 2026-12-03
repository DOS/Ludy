// SPDX-License-Identifier: AGPL-3.0-only
// Product flow PostgreSQL integration tests for eSign Slice 7c-3 (#6092):
//   - 2-way sequential .docx intake tag re-anchoring, preparing handshake, turn advance, sign.today countersign,
//     revision user_id preservation, role renumbering direct_link_state retention, and post-cleanup isDirectLink fallback
//   - Full expiration cleanup and erasure-guard cancellation when docxMergeComplete finishes after expiry/erasure
//   - Confidential hr_contract admin-send with member creator assigned to link-delivery countersigner role
//   - sign.today SQL ordering prioritizes countersign-ready envelopes ahead of 500+ expiring-soon envelopes
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  DEFAULT_MESSAGE_ID_DOMAIN,
  createOrg,
  kernelCommands,
  kernelManifest,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import { Runtime, contentGeneration, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import { generateRawSigningToken, hashSigningToken, signCommands, signManifest, signQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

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

function makePngBase64(width = 160, height = 60): string {
  const chunk = (type: string, data: Uint8Array): Buffer => {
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
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rawBytes = Buffer.alloc(height * (1 + width * 4), 0);
  const idat = chunk('IDAT', deflateSync(rawBytes));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    idat,
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

const VALID_PNG_BASE64 = makePngBase64();

suite('eSign Slice 7c-3 2-way public .docx intake & internal countersign product flows (#6092)', () => {
  const dbName = `ludy_test_sign_7c3_prod_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgId = '';
  let ownerId = '';
  let memberId = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const asSystem = (component: string) => ({ type: 'system' as const, component });
  const ipHash = sha256Hex('203.0.113.99');

  async function ingestPdf(actorUserId: string, targetOrgId: string, tag: string): Promise<{ fileId: string; sha256: string }> {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-7c3-prod-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
    );
    const sha256 = sha256Hex(bytes);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${tag}.pdf`,
        contentType: 'application/pdf',
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey: fileKey(targetOrgId, sha256),
        generation: contentGeneration(sha256),
        source: 'sign_document',
      },
      { actor: asUser(actorUserId), orgId: targetOrgId },
    );
    return { fileId, sha256 };
  }

  async function ingestDocx(actorUserId: string, targetOrgId: string, tag: string): Promise<{ fileId: string; sha256: string }> {
    const docxBytes = Buffer.from(`mock-docx-zip-${tag}`);
    const sha256 = sha256Hex(docxBytes);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${tag}.docx`,
        contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        sizeBytes: docxBytes.byteLength,
        sha256,
        storageKey: fileKey(targetOrgId, sha256),
        generation: contentGeneration(sha256),
        source: 'sign_template_docx',
      },
      { actor: asUser(actorUserId), orgId: targetOrgId },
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
    await setRolePasswords(adminUrl, { ludy_app: 's7c3-prod-app', ludy_worker: 's7c3-prod-worker' });

    const loginUrl = (user: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = pw;
      return u.toString();
    };

    adminPool = createPool({ connectionString: adminUrl, max: 3 });
    appPool = createPool({ connectionString: loginUrl('ludy_app', 's7c3-prod-app'), max: 6 });
    workerPool = createPool({ connectionString: loginUrl('ludy_worker', 's7c3-prod-worker'), max: 3 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    workerRuntime = new Runtime(workerDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerId = await upsertIdentity(appDb, { issuer: 'sign-7c3-p', subject: 'owner', email: 'owner@7c3p.test', name: 'Owner' });
    memberId = await upsertIdentity(appDb, { issuer: 'sign-7c3-p', subject: 'member', email: 'member@7c3p.test', name: 'Member' });
    orgId = (await createOrg(runtime, asUser(ownerId), 'Cong ty 7c3 Prod')).orgId;
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
      [orgId, memberId],
    );
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const rootPool = createPool({ connectionString: ADMIN, max: 1 });
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootPool.end();
    }
  });

  async function setupTwoWayDocxDirectLink(tag: string) {
    const { fileId: pdfFileId } = await ingestPdf(ownerId, orgId, `tpl-${tag}`);
    const { fileId: docxFileId, sha256: docxSha } = await ingestDocx(ownerId, orgId, `tpl-${tag}`);
    const tpl = await runtime.execute<{ templateId: string }>(
      'sign.template.create',
      { title: `Hop dong 2 ben ${tag}`, routingMode: 'sequential', sourceFileId: pdfFileId },
      { actor: asUser(ownerId), orgId },
    );
    await adminPool!.query(
      `UPDATE ludy_sign.template
       SET source_docx_file_id = $3,
           source_docx_storage_key = $4,
           source_docx_generation = $5,
           source_docx_sha256 = $6,
           merge_variables_json = '["company_name"]'::jsonb
       WHERE org_id = $1 AND id = $2`,
      [orgId, tpl.templateId, docxFileId, fileKey(orgId, docxSha), contentGeneration(docxSha), docxSha],
    );
    await adminPool!.query(
      `UPDATE ludy_sign.template_document
       SET source_docx_file_id = $3,
           source_docx_storage_key = $4,
           source_docx_generation = $5,
           source_docx_sha256 = $6,
           merge_variables_json = '["company_name"]'::jsonb
       WHERE org_id = $1 AND template_id = $2 AND doc_index = 1`,
      [orgId, tpl.templateId, docxFileId, fileKey(orgId, docxSha), contentGeneration(docxSha), docxSha],
    );
    await workerRuntime.execute(
      'sign.template.inspect_complete',
      {
        templateId: tpl.templateId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        detectedTags: [
          { roleOrder: 1, roleKey: 'r1', fieldType: 'signature', pageNumber: 1, xNorm: 0.1, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, label: null, required: true },
          { roleOrder: 2, roleKey: 'r2', fieldType: 'signature', pageNumber: 1, xNorm: 0.6, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, label: null, required: true },
        ],
      },
      { actor: asSystem('sign-worker'), orgId },
    );
    await runtime.execute(
      'sign.template.roles_set',
      {
        templateId: tpl.templateId,
        roles: [
          { roleKey: 'r1', signerRole: 'signer', roleLabel: 'Khach hang', routingOrder: 1, deliveryMode: 'link', requireEmailOtp: false },
          { roleKey: 'r2', signerRole: 'signer', roleLabel: 'Dai dien Ben A', routingOrder: 2, deliveryMode: 'link', requireEmailOtp: false, fixedUserId: memberId },
        ],
      },
      { actor: asUser(ownerId), orgId },
    );
    await runtime.execute(
      'sign.template.fields_set',
      {
        templateId: tpl.templateId,
        fields: [
          { roleKey: 'r1', fieldType: 'signature', pageNumber: 1, xNorm: 0.1, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, required: true },
          { roleKey: 'r2', fieldType: 'signature', pageNumber: 1, xNorm: 0.6, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, required: true },
        ],
      },
      { actor: asUser(ownerId), orgId },
    );
    await runtime.execute('sign.template.update', { templateId: tpl.templateId, status: 'active' }, { actor: asUser(ownerId), orgId });
    const directRes = await runtime.execute<{ enabled: boolean; token: string | null }>(
      'sign.template.direct_link_set',
      { templateId: tpl.templateId, enabled: true, requireEmailOtp: false },
      { actor: asUser(ownerId), orgId },
    );
    return {
      templateId: tpl.templateId,
      docxSha,
      directTokenHash: hashSigningToken(directRes.token!),
    };
  }

  it('re-anchors fields after .docx merge, advances 2-way countersign to Today, preserves user_id on revision, and retains isDirectLink after cleanup', async () => {
    const { templateId, docxSha, directTokenHash } = await setupTwoWayDocxDirectLink('main-flow');
    const r1TokenHash = hashSigningToken(generateRawSigningToken());

    const started = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string; envelopeId: string; signerId: string; preparing?: boolean } }>`
        SELECT ludy_sign.public_direct_start(${directTokenHash}, 'Khach Hang A', 'khach@example.com', NULL, ${r1TokenHash}, '{"company_name":"Cong ty ABC"}'::jsonb, ${ipHash}, 'TestUA') AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(started).toMatchObject({ status: 'ok', preparing: true });
    const envId = started!.envelopeId;

    const pendingView = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { state: string } }>`
        SELECT ludy_sign.public_record_view(${r1TokenHash}, ${ipHash}, 'TestUA') AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(pendingView).toMatchObject({ state: 'preparing' });

    const { fileId: mergedPdfId, sha256: mergedPdfSha } = await ingestPdf(ownerId, orgId, `merged-${randomUUID()}`);
    const mergedDone = await workerRuntime.execute<{ inspectStatus: string; pageCount: number | null }>(
      'sign.docx_merge.complete',
      {
        envelopeId: envId,
        sourceDocxSha256: docxSha,
        outcome: 'passed',
        fileId: mergedPdfId,
        storageKey: fileKey(orgId, mergedPdfSha),
        generation: contentGeneration(mergedPdfSha),
        sha256: mergedPdfSha,
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        detectedTags: [
          { roleOrder: 1, roleKey: 'r1', fieldType: 'signature', pageNumber: 1, xNorm: 0.15, yNorm: 0.78, wNorm: 0.25, hNorm: 0.08, label: null, required: true },
          { roleOrder: 2, roleKey: 'r2', fieldType: 'signature', pageNumber: 1, xNorm: 0.65, yNorm: 0.78, wNorm: 0.25, hNorm: 0.08, label: null, required: true },
        ],
      },
      { actor: asSystem('sign-worker'), orgId },
    );
    expect(mergedDone).toMatchObject({ inspectStatus: 'passed', pageCount: 1 });

    const { rows: anchoredFields } = await adminPool!.query<{ role_key: string; x_norm: string; y_norm: string }>(
      `SELECT s.role_key, f.x_norm::text, f.y_norm::text
       FROM ludy_sign.field f
       JOIN ludy_sign.signer s ON s.org_id = f.org_id AND s.id = f.signer_id
       WHERE f.org_id = $1 AND f.envelope_id = $2
       ORDER BY s.routing_order ASC`,
      [orgId, envId],
    );
    expect(anchoredFields).toEqual([
      { role_key: 'r1', x_norm: '0.150000', y_norm: '0.780000' },
      { role_key: 'r2', x_norm: '0.650000', y_norm: '0.780000' },
    ]);

    const readyView = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { state: string; fields: Array<{ id: string }> } }>`
        SELECT ludy_sign.public_record_view(${r1TokenHash}, ${ipHash}, 'TestUA') AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(readyView?.state).toBe('ready');

    const r1Submit = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string } }>`
        SELECT ludy_sign.public_submit(
          ${r1TokenHash},
          true,
          'draw',
          'Khach Hang A',
          ${JSON.stringify([{ fieldId: readyView!.fields[0]!.id, signaturePngBase64: VALID_PNG_BASE64 }])}::jsonb,
          ${ipHash},
          'TestUA',
          ${DEFAULT_MESSAGE_ID_DOMAIN}
        ) AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(r1Submit).toMatchObject({ status: 'ok' });

    const { rows: r2Rows } = await adminPool!.query<{ id: string; status: string; user_id: string | null }>(
      `SELECT id, status, user_id FROM ludy_sign.signer WHERE org_id = $1 AND envelope_id = $2 AND role_key = 'r2'`,
      [orgId, envId],
    );
    expect(r2Rows[0]).toMatchObject({ status: 'pending', user_id: memberId });

    const todayMember = await runtime.query<Array<{ id: string; title: { key: string }; href: string }>>(
      'sign.today',
      {},
      { actor: asUser(memberId), orgId },
    );
    expect(todayMember.some((item) => item.id === `countersign:${envId}` && item.title.key === 'sign.countersignReady')).toBe(true);

    const todayOwner = await runtime.query<Array<{ id: string }>>('sign.today', {}, { actor: asUser(ownerId), orgId });
    expect(todayOwner.some((item) => item.id === `countersign:${envId}`)).toBe(false);

    const selfSign = await runtime.execute<{ token: string; ceremonyPath: string; signerId: string }>(
      'sign.signer.start_self_sign',
      { envelopeId: envId, signerId: r2Rows[0]!.id },
      { actor: asUser(memberId), orgId },
    );
    expect(selfSign.signerId).toBe(r2Rows[0]!.id);
    expect(selfSign.ceremonyPath).toBe(`/-/sign#${selfSign.token}`);

    const rev = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create_revision',
      { parentEnvelopeId: envId, title: 'Hop dong 2 ben v2', voidParent: false },
      { actor: asUser(ownerId), orgId },
    );
    const { rows: revR2 } = await adminPool!.query<{ user_id: string | null }>(
      `SELECT user_id FROM ludy_sign.signer WHERE org_id = $1 AND envelope_id = $2 AND role_key = 'r2'`,
      [orgId, rev.envelopeId],
    );
    expect(revR2[0]?.user_id).toBe(memberId);

    await runtime.execute(
      'sign.template.roles_set',
      {
        templateId,
        roles: [
          { roleKey: 'r1', signerRole: 'signer', roleLabel: 'Khach hang', routingOrder: 2, deliveryMode: 'link', requireEmailOtp: false },
          { roleKey: 'r2', signerRole: 'signer', roleLabel: 'Dai dien Ben A', routingOrder: 3, deliveryMode: 'link', requireEmailOtp: false, fixedUserId: memberId },
        ],
      },
      { actor: asUser(ownerId), orgId },
    );
    const linkStateAfterRenumber = await runtime.query<{ directLink: { enabled: boolean } | null }>(
      'sign.template.get',
      { templateId },
      { actor: asUser(ownerId), orgId },
    );
    expect(linkStateAfterRenumber.directLink?.enabled).toBe(true);

    await adminPool!.query(`UPDATE ludy_sign.envelope SET direct_link_id = NULL WHERE org_id = $1 AND id = $2`, [orgId, envId]);
    const detailAfterPrune = await runtime.query<{ envelope: { isDirectLink: boolean } }>(
      'sign.envelope.get',
      { envelopeId: envId },
      { actor: asUser(ownerId), orgId },
    );
    expect(detailAfterPrune.envelope.isDirectLink).toBe(true);
  });

  it('completes full expiration cleanup when envelope expires during docxMergeComplete', async () => {
    const { docxSha, directTokenHash } = await setupTwoWayDocxDirectLink('expired-merge');
    const r1TokenHash = hashSigningToken(generateRawSigningToken());

    const started = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string; envelopeId: string } }>`
        SELECT ludy_sign.public_direct_start(${directTokenHash}, 'Khach Het Han', 'exp@example.com', NULL, ${r1TokenHash}, '{"company_name":"Exp Co"}'::jsonb, ${ipHash}, 'TestUA') AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(started?.status).toBe('ok');
    const envId = started!.envelopeId;

    await adminPool!.query(
      `UPDATE ludy_sign.envelope SET expires_at = now() - interval '1 minute' WHERE org_id = $1 AND id = $2`,
      [orgId, envId],
    );

    const { fileId: mergedPdfId, sha256: mergedPdfSha } = await ingestPdf(ownerId, orgId, `exp-merged-${randomUUID()}`);
    await workerRuntime.execute(
      'sign.docx_merge.complete',
      {
        envelopeId: envId,
        sourceDocxSha256: docxSha,
        outcome: 'passed',
        fileId: mergedPdfId,
        storageKey: fileKey(orgId, mergedPdfSha),
        generation: contentGeneration(mergedPdfSha),
        sha256: mergedPdfSha,
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        detectedTags: [
          { roleOrder: 1, roleKey: 'r1', fieldType: 'signature', pageNumber: 1, xNorm: 0.1, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, label: null, required: true },
          { roleOrder: 2, roleKey: 'r2', fieldType: 'signature', pageNumber: 1, xNorm: 0.6, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, label: null, required: true },
        ],
      },
      { actor: asSystem('sign-worker'), orgId },
    );

    const { rows: envRows } = await adminPool!.query<{ status: string }>(
      `SELECT status FROM ludy_sign.envelope WHERE org_id = $1 AND id = $2`,
      [orgId, envId],
    );
    expect(envRows[0]?.status).toBe('expired');

    const { rows: signerRows } = await adminPool!.query<{ status: string }>(
      `SELECT status FROM ludy_sign.signer WHERE org_id = $1 AND envelope_id = $2`,
      [orgId, envId],
    );
    expect(signerRows.every((s) => s.status === 'expired')).toBe(true);

    const { rows: tokenRows } = await adminPool!.query<{ revoked_at: Date | null }>(
      `SELECT revoked_at FROM ludy_sign.signing_token WHERE org_id = $1 AND envelope_id = $2`,
      [orgId, envId],
    );
    expect(tokenRows[0]?.revoked_at).not.toBeNull();

    const { rows: eventRows } = await adminPool!.query<{ event_type: string }>(
      `SELECT event_type FROM ludy_sign.signing_event WHERE org_id = $1 AND envelope_id = $2 AND event_type = 'envelope_expired'`,
      [orgId, envId],
    );
    expect(eventRows).toHaveLength(1);
  });

  it('aborts auto-send in docxMergeComplete if an intake signer was erased while draft', async () => {
    const { docxSha, directTokenHash } = await setupTwoWayDocxDirectLink('erased-merge');
    const r1TokenHash = hashSigningToken(generateRawSigningToken());

    const started = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string; envelopeId: string } }>`
        SELECT ludy_sign.public_direct_start(${directTokenHash}, 'Khach Bi Xoa', 'erase-me@example.com', NULL, ${r1TokenHash}, '{"company_name":"Erase Co"}'::jsonb, ${ipHash}, 'TestUA') AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(started?.status).toBe('ok');
    const envId = started!.envelopeId;

    await runtime.execute(
      'kernel.personal_data.erase',
      { value: 'erase-me@example.com' },
      { actor: asMfa(ownerId), orgId },
    );

    const { fileId: mergedPdfId, sha256: mergedPdfSha } = await ingestPdf(ownerId, orgId, `erased-merged-${randomUUID()}`);
    const mergeRes = await workerRuntime.execute<{ inspectStatus: string; pageCount: number | null }>(
      'sign.docx_merge.complete',
      {
        envelopeId: envId,
        sourceDocxSha256: docxSha,
        outcome: 'passed',
        fileId: mergedPdfId,
        storageKey: fileKey(orgId, mergedPdfSha),
        generation: contentGeneration(mergedPdfSha),
        sha256: mergedPdfSha,
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        detectedTags: [
          { roleOrder: 1, roleKey: 'r1', fieldType: 'signature', pageNumber: 1, xNorm: 0.1, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, label: null, required: true },
          { roleOrder: 2, roleKey: 'r2', fieldType: 'signature', pageNumber: 1, xNorm: 0.6, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, label: null, required: true },
        ],
      },
      { actor: asSystem('sign-worker'), orgId },
    );
    expect(mergeRes).toMatchObject({ inspectStatus: 'failed', pageCount: null });

    const { rows: envRows } = await adminPool!.query<{ status: string; inspect_status: string }>(
      `SELECT status, inspect_status FROM ludy_sign.envelope WHERE org_id = $1 AND id = $2`,
      [orgId, envId],
    );
    expect(envRows[0]).toMatchObject({ status: 'draft', inspect_status: 'failed' });
  });

  it('aborts auto-send in docxMergeComplete if internal countersigner account becomes disabled while draft', async () => {
    const { docxSha, directTokenHash } = await setupTwoWayDocxDirectLink('disabled-merge');
    const r1TokenHash = hashSigningToken(generateRawSigningToken());

    const started = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string; envelopeId: string } }>`
        SELECT ludy_sign.public_direct_start(${directTokenHash}, 'Khach Disabled', 'disabled-check@example.com', NULL, ${r1TokenHash}, '{"company_name":"Disabled Co"}'::jsonb, ${ipHash}, 'TestUA') AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(started?.status).toBe('ok');
    const envId = started!.envelopeId;

    await adminPool!.query(`UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1`, [memberId]);
    try {
      const { fileId: mergedPdfId, sha256: mergedPdfSha } = await ingestPdf(ownerId, orgId, `disabled-merged-${randomUUID()}`);
      const mergeRes = await workerRuntime.execute<{ inspectStatus: string; pageCount: number | null }>(
        'sign.docx_merge.complete',
        {
          envelopeId: envId,
          sourceDocxSha256: docxSha,
          outcome: 'passed',
          fileId: mergedPdfId,
          storageKey: fileKey(orgId, mergedPdfSha),
          generation: contentGeneration(mergedPdfSha),
          sha256: mergedPdfSha,
          pageCount: 1,
          pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
          detectedTags: [
            { roleOrder: 1, roleKey: 'r1', fieldType: 'signature', pageNumber: 1, xNorm: 0.1, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, label: null, required: true },
            { roleOrder: 2, roleKey: 'r2', fieldType: 'signature', pageNumber: 1, xNorm: 0.6, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, label: null, required: true },
          ],
        },
        { actor: asSystem('sign-worker'), orgId },
      );
      expect(mergeRes).toMatchObject({ inspectStatus: 'failed', pageCount: null });

      const { rows: envRows } = await adminPool!.query<{ status: string; inspect_status: string }>(
        `SELECT status, inspect_status FROM ludy_sign.envelope WHERE org_id = $1 AND id = $2`,
        [orgId, envId],
      );
      expect(envRows[0]).toMatchObject({ status: 'draft', inspect_status: 'failed' });
    } finally {
      await adminPool!.query(`UPDATE ludy_kernel.user_account SET disabled_at = NULL WHERE id = $1`, [memberId]);
    }
  });

  it('allows owner to send member-created hr_contract draft when creator holds link-delivery countersigner role', async () => {
    const { fileId } = await ingestPdf(memberId, orgId, 'hr-member-draft');
    await adminPool!.query(
      `UPDATE ludy_kernel.tenant_member SET role = 'admin' WHERE org_id = $1 AND user_id = $2`,
      [orgId, memberId],
    );
    let created: { envelopeId: string };
    try {
      created = await runtime.execute<{ envelopeId: string }>(
        'sign.envelope.create',
        { title: 'Hop dong lao dong Noi bo', sourceFileId: fileId, routingMode: 'sequential', sourceKind: 'hr_contract', sourceId: randomUUID() },
        { actor: asUser(memberId), orgId },
      );
    } finally {
      await adminPool!.query(
        `UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2`,
        [orgId, memberId],
      );
    }
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: created.envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
      },
      { actor: asSystem('sign-worker'), orgId },
    );

    const ext = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: created.envelopeId,
        signerRole: 'signer',
        roleLabel: 'Ung vien',
        name: 'Ung vien A',
        email: 'candidate@example.com',
        routingOrder: 1,
        deliveryMode: 'email',
      },
      { actor: asUser(memberId), orgId },
    );
    const { rows: ctrRows } = await adminPool!.query<{ id: string }>(
      `INSERT INTO ludy_sign.signer (
         org_id, envelope_id, role_key, signer_role, role_label, name, email, routing_order,
         delivery_mode, user_id, require_email_otp, status, created_at, updated_at
       ) VALUES ($1, $2, 'r2', 'signer', 'Nguoi tao', 'Member', 'member@7c3p.test', 2, 'link', $3, false, 'waiting', now(), now())
       RETURNING id`,
      [orgId, created.envelopeId, memberId],
    );
    const ctrId = ctrRows[0]!.id;

    await runtime.execute(
      'sign.field.set',
      {
        envelopeId: created.envelopeId,
        fields: [
          { signerId: ext.signerId, fieldType: 'signature', pageNumber: 1, xNorm: 0.1, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, required: true },
          { signerId: ctrId, fieldType: 'signature', pageNumber: 1, xNorm: 0.6, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, required: true },
        ],
      },
      { actor: asUser(memberId), orgId },
    );

    const sent = await runtime.execute<{ status: string }>(
      'sign.envelope.send',
      { envelopeId: created.envelopeId },
      { actor: asUser(ownerId), orgId },
    );
    expect(sent.status).toBe('sent');
  });

  it('orders countersign-ready envelopes ahead of 500+ expiring-soon envelopes before LIMIT 500 in sign.today', async () => {
    const priorityMemberId = await upsertIdentity(createDb(appPool!), {
      issuer: 'sign-7c3-p',
      subject: 'priority-member',
      email: 'priority-member@7c3p.test',
      name: 'Priority Member',
    });
    await adminPool!.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
      [orgId, priorityMemberId],
    );

    const { fileId, sha256 } = await ingestPdf(ownerId, orgId, 'today-priority');
    const storageKey = fileKey(orgId, sha256);
    const generation = contentGeneration(sha256);
    await adminPool!.query(
      `INSERT INTO ludy_sign.envelope (
         org_id, title, source_file_id, source_storage_key, source_generation, source_sha256,
         status, routing_mode, inspect_status, page_count, expires_at, created_by
       )
       SELECT $1, 'Expiring ' || gs, $2, $3, $4, $5, 'sent', 'parallel', 'passed', 1, now() + interval '12 hours', $6
       FROM pg_catalog.generate_series(1, 505) AS gs`,
      [orgId, fileId, storageKey, generation, sha256, ownerId],
    );

    const targetEnv = await adminPool!.query<{ id: string }>(
      `INSERT INTO ludy_sign.envelope (
         org_id, title, source_file_id, source_storage_key, source_generation, source_sha256,
         status, routing_mode, inspect_status, page_count, expires_at, created_by
       ) VALUES ($1, 'Countersign Priority', $2, $3, $4, $5, 'in_progress', 'sequential', 'passed', 1, now() + interval '20 days', $6)
       RETURNING id`,
      [orgId, fileId, storageKey, generation, sha256, ownerId],
    );
    const targetEnvId = targetEnv.rows[0]!.id;
    await adminPool!.query(
      `INSERT INTO ludy_sign.signer (
         org_id, envelope_id, role_key, signer_role, role_label, name, routing_order,
         delivery_mode, user_id, require_email_otp, status, created_at, updated_at
       ) VALUES ($1, $2, 'r2', 'signer', 'Ben A', 'Priority Member', 2, 'link', $3, false, 'pending', now(), now())`,
      [orgId, targetEnvId, priorityMemberId],
    );

    const todayMember = await runtime.query<Array<{ id: string }>>('sign.today', {}, { actor: asUser(priorityMemberId), orgId });
    expect(todayMember[0]?.id).toBe(`countersign:${targetEnvId}`);
  });
});
