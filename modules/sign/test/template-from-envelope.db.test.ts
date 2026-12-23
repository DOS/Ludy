// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration & security tests for eSign Wave 39C (Slice 114, #12008):
//   - 1-click conversion from completed/sent/draft envelopes to reusable templates (sign.template.create_from_envelope)
//   - Uses original unsealed source PDF (never sealed PDF)
//   - Preserves field coordinates, types, required flags, validation masks, options, and role structure
//   - Strictly strips signer PII (names, emails, phones, personal role labels, fixed user_ids, filled values, signatures, invite text)
//   - Enforces hr_contract and meeting_minutes confidentiality boundaries + cross-tenant RLS + viewer read-only
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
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
  buildGenericReusableRoleLabel,
  signCommands,
  signManifest,
  signQueries,
} from '../src/index.ts';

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

describe('buildGenericReusableRoleLabel pure helper (#12008)', () => {
  it('maps Vietnamese party labels and English signer labels cleanly without PII', () => {
    expect(buildGenericReusableRoleLabel(0, 'signer', 'party_vi')).toBe('Bên A');
    expect(buildGenericReusableRoleLabel(1, 'signer', 'party_vi')).toBe('Bên B');
    expect(buildGenericReusableRoleLabel(0, 'approver', 'party_vi')).toBe('Người phê duyệt 1');
    expect(buildGenericReusableRoleLabel(0, 'cc', 'party_vi')).toBe('Người nhận bản sao 1');

    expect(buildGenericReusableRoleLabel(0, 'signer', 'signer_en')).toBe('Signer 1');
    expect(buildGenericReusableRoleLabel(1, 'signer', 'signer_en')).toBe('Signer 2');
    expect(buildGenericReusableRoleLabel(0, 'approver', 'signer_en')).toBe('Approver 1');
    expect(buildGenericReusableRoleLabel(0, 'cc', 'signer_en')).toBe('CC 1');
  });
});

suite('eSign Wave 39C: sign.template.create_from_envelope on PostgreSQL 17 (#12008)', () => {
  const dbName = `ludy_test_sign_env2tpl_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  let viewerA = '';
  let ownerB = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asWorker = { type: 'system' as const, component: 'sign.worker' };

  async function ingestPdf(
    actorUserId: string,
    orgId: string,
    tag: string,
    source: 'sign_document' | 'sign_sealed' | 'sign_certificate' = 'sign_document',
  ): Promise<{ fileId: string; sha256: string; storageKey: string; generation: string }> {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-w39c-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
    );
    const sha256 = sha256Hex(bytes);
    const storageKey = fileKey(orgId, sha256);
    const generation = contentGeneration(sha256);
    const execRuntime = source === 'sign_document' ? runtime : workerRuntime;
    const actor = source === 'sign_document' ? asUser(actorUserId) : asWorker;
    const { fileId } = await execRuntime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${tag}.pdf`,
        contentType: source === 'sign_certificate' ? 'application/json' : 'application/pdf',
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

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'w39c-app-pw', ludy_worker: 'w39c-worker-pw' });

    const loginUrl = (user: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = pw;
      return u.toString();
    };

    adminPool = createPool({ connectionString: adminUrl, max: 3 });
    appPool = createPool({ connectionString: loginUrl('ludy_app', 'w39c-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: loginUrl('ludy_worker', 'w39c-worker-pw'), max: 3 });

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
      issuer: 'w39c',
      subject: 'owner-a',
      email: 'ownera@w39c.test',
      name: 'Owner A',
    });
    memberA = await upsertIdentity(appDb, {
      issuer: 'w39c',
      subject: 'member-a',
      email: 'membera@w39c.test',
      name: 'Member A',
    });
    viewerA = await upsertIdentity(appDb, {
      issuer: 'w39c',
      subject: 'viewer-a',
      email: 'viewera@w39c.test',
      name: 'Viewer A',
    });
    ownerB = await upsertIdentity(appDb, {
      issuer: 'w39c',
      subject: 'owner-b',
      email: 'ownerb@w39c.test',
      name: 'Owner B',
    });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Cong ty W39C A')).orgId;
    orgB = (await createOrg(runtime, asUser(ownerB), 'Cong ty W39C B')).orgId;

    await adminPool.query(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'member'), ($1::uuid, $3::uuid, 'viewer')",
      [orgA, memberA, viewerA],
    );
  }, 120_000);

  afterAll(async () => {
    await workerPool?.end();
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1 });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  }, 60_000);

  it('converts a completed sealed envelope into a PII-stripped reusable template using the original unsealed PDF', async () => {
    const sourcePdf = await ingestPdf(ownerA, orgA, 'service-contract-original');
    const sealedPdf = await ingestPdf(ownerA, orgA, 'service-contract-sealed', 'sign_sealed');

    const env = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: 'Hop dong dich vu thiet ke - Tran Thi Secret',
        subject: 'Moi anh Nguyen Van Secret ky hop dong',
        message: 'Lien he 0000000001 hoac secret@example.com',
        sourceKind: 'standalone',
        sourceFileId: sourcePdf.fileId,
        routingMode: 'sequential',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: env.envelopeId,
        outcome: 'passed',
        pageCount: 2,
        pageDimensions: [
          { page: 1, widthPt: 595, heightPt: 842, rotation: 0 },
          { page: 2, widthPt: 595, heightPt: 842, rotation: 0 },
        ],
        pages: [
          { page: 1, text: 'Trang 1 hop dong dich vu' },
          { page: 2, text: 'Trang 2 ky ten' },
        ],
      },
      { actor: asWorker, orgId: orgA },
    );

    const signer1 = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: env.envelopeId,
        routingOrder: 1,
        signerRole: 'signer',
        roleLabel: 'Giam doc Tran Thi Secret',
        name: 'Tran Thi Secret',
        email: 'tran.secret@example.com',
        phone: '+84000000001',
        deliveryMode: 'email',
        requireEmailOtp: true,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const signer2 = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: env.envelopeId,
        routingOrder: 2,
        signerRole: 'signer',
        roleLabel: 'Khach hang Le Van Private',
        name: 'Le Van Private',
        email: 'le.private@example.com',
        phone: '+84000000002',
        deliveryMode: 'link',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const fieldSet = await runtime.execute<{ fieldIds: string[] }>(
      'sign.field.set',
      {
        envelopeId: env.envelopeId,
        fields: [
          {
            signerId: signer1.signerId,
            fieldType: 'signature',
            fieldKey: 'chu_ky_tran_thi_secret',
            label: 'Chu ky Tran Thi Secret',
            pageNumber: 2,
            xNorm: 0.12,
            yNorm: 0.72,
            wNorm: 0.25,
            hNorm: 0.08,
            required: true,
            proposedByAi: false,
          },
          {
            signerId: signer2.signerId,
            fieldType: 'signature',
            fieldKey: 'party_b_sig',
            label: 'Chu ky Ben B',
            pageNumber: 2,
            xNorm: 0.55,
            yNorm: 0.72,
            wNorm: 0.25,
            hNorm: 0.08,
            required: true,
            proposedByAi: false,
          },
          {
            signerId: signer2.signerId,
            fieldType: 'text',
            fieldKey: 'customer_phone',
            label: 'So dien thoai',
            pageNumber: 1,
            xNorm: 0.55,
            yNorm: 0.31,
            wNorm: 0.28,
            hNorm: 0.045,
            required: true,
            proposedByAi: false,
            validation: { preset: 'vn_phone', minLength: 10, maxLength: 12, hint: 'Nhap SDT VN' },
          },
          {
            signerId: signer2.signerId,
            fieldType: 'dropdown',
            fieldKey: 'service_tier',
            label: 'Goi dich vu',
            pageNumber: 1,
            xNorm: 0.55,
            yNorm: 0.42,
            wNorm: 0.28,
            hNorm: 0.045,
            required: true,
            proposedByAi: false,
            options: ['Co ban', 'Tieu chuan', 'Goi Tran Thi Secret'],
          },
          {
            signerId: signer2.signerId,
            fieldType: 'text',
            fieldKey: 'extra_note',
            label: 'Ghi chu them',
            pageNumber: 1,
            xNorm: 0.55,
            yNorm: 0.52,
            wNorm: 0.28,
            hNorm: 0.045,
            required: false,
            proposedByAi: false,
            condition: {
              mode: 'all',
              rules: [{ fieldKey: 'service_tier', op: 'equals', value: 'Goi Tran Thi Secret' }],
            },
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // Send and mark completed with filled values, drawn signature PNG, delegated_from metadata, and a distinct sealed PDF.
    await runtime.execute('sign.envelope.send', { envelopeId: env.envelopeId }, { actor: asUser(ownerA), orgId: orgA });
    await adminPool!.query(
      `UPDATE ludy_sign.signer
         SET delegated_from_name = 'Tran Thi Secret',
             delegated_from_email = 'tran.secret@example.com',
             name = 'Pham Van Delegate',
             email = 'delegate@example.com'
       WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, signer1.signerId],
    );
    await adminPool!.query(
      `UPDATE ludy_sign.field
         SET value_text = '0000000002',
             signature_png_base64 = $3,
             filled_at = now()
       WHERE org_id = $1::uuid AND envelope_id = $2::uuid`,
      [orgA, env.envelopeId, VALID_PNG_BASE64],
    );
    await adminPool!.query(
      `UPDATE ludy_sign.envelope
         SET status = 'completed',
             completed_at = now(),
             sealed_file_id = $3::uuid,
             sealed_storage_key = $4,
             sealed_generation = $5,
             sealed_sha256 = $6,
             seal_status = 'sealed'
       WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, env.envelopeId, sealedPdf.fileId, sealedPdf.storageKey, sealedPdf.generation, sealedPdf.sha256],
    );
    expect(fieldSet.fieldIds).toHaveLength(5);

    // Convert completed envelope to reusable template in 1 click.
    const created = await runtime.execute<{
      templateId: string;
      title: string;
      status: string;
      inspectStatus: string;
      version: number;
      rolesCount: number;
      fieldsCount: number;
      documentCount: number;
      strippedPii: true;
    }>(
      'sign.template.create_from_envelope',
      { envelopeId: env.envelopeId },
      { actor: asUser(memberA), orgId: orgA },
    );

    expect(created.title).toBe('Mẫu ký dùng lại');
    expect(created.status).toBe('active');
    expect(created.inspectStatus).toBe('passed');
    expect(created.rolesCount).toBe(2);
    expect(created.fieldsCount).toBe(5);
    expect(created.documentCount).toBe(1);
    expect(created.strippedPii).toBe(true);

    // Verify original unsealed PDF is used (NEVER sealed PDF) and invite subject/message are stripped.
    const tplRow = await adminPool!.query<{
      source_file_id: string;
      source_sha256: string;
      subject: string | null;
      message: string | null;
      shared_summary_json: unknown;
    }>(
      `SELECT source_file_id, source_sha256, subject, message, shared_summary_json
         FROM ludy_sign.template
        WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, created.templateId],
    );
    expect(tplRow.rows[0]?.source_file_id).toBe(sourcePdf.fileId);
    expect(tplRow.rows[0]?.source_file_id).not.toBe(sealedPdf.fileId);
    expect(tplRow.rows[0]?.source_sha256).toBe(sourcePdf.sha256);
    expect(tplRow.rows[0]?.subject).toBeNull();
    expect(tplRow.rows[0]?.message).toBeNull();
    expect(tplRow.rows[0]?.shared_summary_json).toBeNull();

    // Verify roles are generic reusable labels with zero PII and fixed_user_id === null.
    const roleRows = await adminPool!.query<{
      role_key: string;
      signer_role: string;
      role_label: string;
      routing_order: number;
      delivery_mode: string;
      require_email_otp: boolean;
      fixed_user_id: string | null;
    }>(
      `SELECT role_key, signer_role, role_label, routing_order, delivery_mode, require_email_otp, fixed_user_id
         FROM ludy_sign.template_role
        WHERE org_id = $1::uuid AND template_id = $2::uuid
        ORDER BY routing_order ASC`,
      [orgA, created.templateId],
    );
    expect(roleRows.rows).toEqual([
      {
        role_key: 'r1',
        signer_role: 'signer',
        role_label: 'Bên A',
        routing_order: 1,
        delivery_mode: 'email',
        require_email_otp: true,
        fixed_user_id: null,
      },
      {
        role_key: 'r2',
        signer_role: 'signer',
        role_label: 'Bên B',
        routing_order: 2,
        delivery_mode: 'link',
        require_email_otp: false,
        fixed_user_id: null,
      },
    ]);

    // Verify fields preserve coordinates, types, required flags, validation masks, and options.
    const detail = await runtime.query<{
      template: { id: string; title: string; subject: string | null; message: string | null };
      roles: Array<{ roleLabel: string; fixedUserId: string | null }>;
      fields: Array<{
        fieldKey: string | null;
        fieldType: string;
        pageNumber: number;
        xNorm: number;
        yNorm: number;
        wNorm: number;
        hNorm: number;
        required: boolean;
        options?: string[] | null;
        validation?: { preset: string; minLength?: number; maxLength?: number; hint?: string } | null;
      }>;
    }>('sign.template.get', { templateId: created.templateId }, { actor: asUser(memberA), orgId: orgA });

    const serialized = JSON.stringify(detail);
    expect(serialized).not.toContain('Tran Thi Secret');
    expect(serialized).not.toContain('tran_thi_secret');
    expect(serialized).not.toContain('tran.secret@example.com');
    expect(serialized).not.toContain('Le Van Private');
    expect(serialized).not.toContain('le.private@example.com');
    expect(serialized).not.toContain('0000000002');
    expect(serialized).not.toContain('0000000001');
    expect(serialized).not.toContain(VALID_PNG_BASE64);

    const phoneField = detail.fields.find((f) => f.fieldKey === 'customer_phone');
    expect(phoneField).toMatchObject({
      fieldType: 'text',
      pageNumber: 1,
      xNorm: 0.55,
      yNorm: 0.31,
      wNorm: 0.28,
      hNorm: 0.045,
      required: true,
      validation: { preset: 'vn_phone', minLength: 10, maxLength: 12, hint: 'Nhap SDT VN' },
    });

    const tierField = detail.fields.find((f) => f.fieldKey === 'service_tier');
    expect(tierField).toMatchObject({
      fieldType: 'dropdown',
      pageNumber: 1,
      xNorm: 0.55,
      yNorm: 0.42,
      required: true,
      options: ['Co ban', 'Tieu chuan', 'Lựa chọn 1'],
    });
  });

  it('supports draft envelopes with signer_en role labels, rejects voided envelopes, and enforces viewer & cross-org checks', async () => {
    const pdf = await ingestPdf(ownerA, orgA, 'draft-and-void');
    const draftEnv = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'Draft NDA', sourceKind: 'standalone', sourceFileId: pdf.fileId, routingMode: 'parallel' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: draftEnv.envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        pages: [{ page: 1, text: 'Draft NDA text' }],
      },
      { actor: asWorker, orgId: orgA },
    );
    await runtime.execute(
      'sign.signer.add',
      {
        envelopeId: draftEnv.envelopeId,
        routingOrder: 1,
        signerRole: 'signer',
        roleLabel: 'Personal Name NDA',
        name: 'Nguyen NDA',
        deliveryMode: 'link',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const fromDraft = await runtime.execute<{ templateId: string; rolesCount: number }>(
      'sign.template.create_from_envelope',
      { envelopeId: draftEnv.envelopeId, roleLabelStyle: 'signer_en' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(fromDraft.rolesCount).toBe(1);
    const roles = await adminPool!.query<{ role_label: string }>(
      'SELECT role_label FROM ludy_sign.template_role WHERE org_id = $1::uuid AND template_id = $2::uuid',
      [orgA, fromDraft.templateId],
    );
    expect(roles.rows[0]?.role_label).toBe('Signer 1');

    // Viewer cannot create templates.
    await expect(
      runtime.execute(
        'sign.template.create_from_envelope',
        { envelopeId: draftEnv.envelopeId },
        { actor: asUser(viewerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Cross-org caller gets 404.
    await expect(
      runtime.execute(
        'sign.template.create_from_envelope',
        { envelopeId: draftEnv.envelopeId },
        { actor: asUser(ownerB), orgId: orgB },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_ENVELOPE_NOT_FOUND', status: 404 });

    // Voided envelope is refused with 409 SIGN_ENVELOPE_NOT_ACTIVE.
    await adminPool!.query(
      "UPDATE ludy_sign.envelope SET status = 'voided', voided_at = now() WHERE org_id = $1::uuid AND id = $2::uuid",
      [orgA, draftEnv.envelopeId],
    );
    await expect(
      runtime.execute(
        'sign.template.create_from_envelope',
        { envelopeId: draftEnv.envelopeId },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_ENVELOPE_NOT_ACTIVE', status: 409 });
  });

  it('refuses pending and completed Word-merged envelopes so filled merge values never leak into org templates', async () => {
    const pdf = await ingestPdf(ownerA, orgA, 'merged-word-env');
    const pendingMergeEnv = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'Merged Draft', sourceKind: 'standalone', sourceFileId: pdf.fileId, routingMode: 'parallel' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await adminPool!.query(
      `UPDATE ludy_sign.envelope
         SET pending_merge_values_json = '{"customer_name":"Nguyen Van Merge"}'::jsonb
       WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, pendingMergeEnv.envelopeId],
    );
    await expect(
      runtime.execute(
        'sign.template.create_from_envelope',
        { envelopeId: pendingMergeEnv.envelopeId },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_DOCX_MERGE_PENDING', status: 409 });

    // Clear pending_merge_values_json and mark envelope_created event as pendingDocxMerge = true (completed merge).
    await adminPool!.query(
      `UPDATE ludy_sign.envelope SET pending_merge_values_json = NULL WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, pendingMergeEnv.envelopeId],
    );
    const client = await adminPool!.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL session_replication_role = 'replica'");
      await client.query(
        `UPDATE ludy_sign.signing_event
           SET payload_json = jsonb_set(COALESCE(payload_json, '{}'::jsonb), '{pendingDocxMerge}', 'true'::jsonb)
         WHERE org_id = $1::uuid AND envelope_id = $2::uuid AND event_type = 'envelope_created'`,
        [orgA, pendingMergeEnv.envelopeId],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    await expect(
      runtime.execute(
        'sign.template.create_from_envelope',
        { envelopeId: pendingMergeEnv.envelopeId },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_MERGED_ENVELOPE_CONTAINS_VALUES', status: 409 });

    // A duplicated standalone envelope reusing the merged PDF SHA-256 is also refused via document_inspected check.
    const dupMergedEnv = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'Duplicate of Merged', sourceKind: 'standalone', sourceFileId: pdf.fileId, routingMode: 'parallel' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await adminPool!.query(
      `INSERT INTO ludy_sign.signing_event (
         org_id, envelope_id, seq, event_type, actor_type, actor_label, document_sha256, prev_event_hash, event_hash, payload_json
       )
       VALUES (
         $1::uuid, $2::uuid, 99, 'document_inspected', 'system', 'system', $3, repeat('0', 64), repeat('a', 64),
         '{"mergedFromDocxSha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}'::jsonb
       )`,
      [orgA, pendingMergeEnv.envelopeId, pdf.sha256],
    );
    await expect(
      runtime.execute(
        'sign.template.create_from_envelope',
        { envelopeId: dupMergedEnv.envelopeId },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_MERGED_ENVELOPE_CONTAINS_VALUES', status: 409 });

    // Quote-generated envelopes (direct and duplicated sharing the file) are refused with 409.
    const quotePdf = await ingestPdf(ownerA, orgA, 'crm-quote-pdf');
    const quoteEnv = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: 'Bao gia khach hang A',
        sourceKind: 'crm_quote',
        sourceId: randomUUID(),
        sourceFileId: quotePdf.fileId,
        routingMode: 'parallel',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await expect(
      runtime.execute(
        'sign.template.create_from_envelope',
        { envelopeId: quoteEnv.envelopeId },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_MERGED_ENVELOPE_CONTAINS_VALUES', status: 409 });

    const dupQuoteEnv = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'Copied Quote PDF', sourceKind: 'standalone', sourceFileId: quotePdf.fileId, routingMode: 'parallel' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await expect(
      runtime.execute(
        'sign.template.create_from_envelope',
        { envelopeId: dupQuoteEnv.envelopeId },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_MERGED_ENVELOPE_CONTAINS_VALUES', status: 409 });

    // Sales order and project acceptance envelopes (direct and duplicated) are also refused with 409.
    const orderPdf = await ingestPdf(ownerA, orgA, 'crm-order-pdf');
    const orderEnv = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: 'Generated crm_order',
        sourceKind: 'crm_order',
        sourceId: randomUUID(),
        sourceFileId: orderPdf.fileId,
        routingMode: 'parallel',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await expect(
      runtime.execute(
        'sign.template.create_from_envelope',
        { envelopeId: orderEnv.envelopeId },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_MERGED_ENVELOPE_CONTAINS_VALUES', status: 409 });

    const dupOrderEnv = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'Copied crm_order', sourceKind: 'standalone', sourceFileId: orderPdf.fileId, routingMode: 'parallel' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await expect(
      runtime.execute(
        'sign.template.create_from_envelope',
        { envelopeId: dupOrderEnv.envelopeId },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_MERGED_ENVELOPE_CONTAINS_VALUES', status: 409 });

    // Externally archived signed contracts (direct and duplicated sharing the file) are refused with 409.
    const extPdf = await ingestPdf(ownerA, orgA, 'external-signed-contract');
    const extRes = await adminPool!.query<{ id: string }>(
      `INSERT INTO ludy_sign.envelope (
         org_id, title, status, routing_mode, source_kind,
         source_file_id, source_storage_key, source_generation, source_sha256,
         inspect_status, created_by
       )
       VALUES (
         $1::uuid, 'External Signed Contract', 'completed', 'parallel', 'external_archived',
         $2::uuid, $3, $4, $5,
         'passed', $6::uuid
       )
       RETURNING id`,
      [orgA, extPdf.fileId, extPdf.storageKey, extPdf.generation, extPdf.sha256, ownerA],
    );
    const extEnvId = extRes.rows[0]!.id;
    await expect(
      runtime.execute(
        'sign.template.create_from_envelope',
        { envelopeId: extEnvId },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_EXTERNAL_ARCHIVE_UNSUPPORTED', status: 409 });

    const dupExtEnv = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'Copied External Contract', sourceKind: 'standalone', sourceFileId: extPdf.fileId, routingMode: 'parallel' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await expect(
      runtime.execute(
        'sign.template.create_from_envelope',
        { envelopeId: dupExtEnv.envelopeId },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_EXTERNAL_ARCHIVE_UNSUPPORTED', status: 409 });

    // Duplicated envelope whose PDF was later rotated/replaced (new file_id/sha256) still fails via duplicatedFromEnvelopeId lineage.
    const rotatedPdf = await ingestPdf(ownerA, orgA, 'rotated-from-external');
    const rotatedDupEnv = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'Rotated Copy', sourceKind: 'standalone', sourceFileId: rotatedPdf.fileId, routingMode: 'parallel' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const lineageClient = await adminPool!.connect();
    try {
      await lineageClient.query('BEGIN');
      await lineageClient.query("SET LOCAL session_replication_role = 'replica'");
      await lineageClient.query(
        `UPDATE ludy_sign.signing_event
           SET payload_json = jsonb_set(COALESCE(payload_json, '{}'::jsonb), '{duplicatedFromEnvelopeId}', to_jsonb($3::text))
         WHERE org_id = $1::uuid AND envelope_id = $2::uuid AND event_type = 'envelope_created'`,
        [orgA, rotatedDupEnv.envelopeId, extEnvId],
      );
      await lineageClient.query('COMMIT');
    } catch (err) {
      await lineageClient.query('ROLLBACK');
      throw err;
    } finally {
      lineageClient.release();
    }
    await expect(
      runtime.execute(
        'sign.template.create_from_envelope',
        { envelopeId: rotatedDupEnv.envelopeId },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_EXTERNAL_ARCHIVE_UNSUPPORTED', status: 409 });
  });

  it('enforces hr_contract and meeting_minutes confidentiality boundaries without existence leaks', async () => {
    const hrPdf = await ingestPdf(ownerA, orgA, 'hr-confidential');
    const hrEnv = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: 'HDLD confidential',
        sourceKind: 'hr_contract',
        sourceId: randomUUID(),
        sourceFileId: hrPdf.fileId,
        routingMode: 'parallel',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // Unauthorized regular member gets 404 (no existence oracle).
    await expect(
      runtime.execute(
        'sign.template.create_from_envelope',
        { envelopeId: hrEnv.envelopeId },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_ENVELOPE_NOT_FOUND', status: 404 });

    // Even owner cannot convert an hr_contract envelope into an org-wide template (403).
    await expect(
      runtime.execute(
        'sign.template.create_from_envelope',
        { envelopeId: hrEnv.envelopeId },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_FORBIDDEN', status: 403 });

    // Seed a completed meeting_minutes envelope readable ONLY by ownerA (retained_reader_ids = [ownerA]).
    const mtgPdf = await ingestPdf(ownerA, orgA, 'meeting-minutes-confidential');
    let mtgEnvId = '';
    const mtgClient = await adminPool!.connect();
    try {
      await mtgClient.query('BEGIN');
      await mtgClient.query("SET LOCAL session_replication_role = 'replica'");
      const mtgRes = await mtgClient.query<{ id: string }>(
        `INSERT INTO ludy_sign.envelope (
           org_id, title, status, routing_mode, source_kind, source_id, source_revision,
           source_file_id, source_storage_key, source_generation, source_sha256,
           inspect_status, retained_org_visible, retained_reader_ids, created_by
         )
         VALUES (
           $1::uuid, 'Bien ban hop HDQT', 'completed', 'parallel', 'meeting_minutes', $2::uuid, 'legacy',
           $3::uuid, $4, $5, $6,
           'passed', false, ARRAY[$7::uuid], $7::uuid
         )
         RETURNING id`,
        [orgA, randomUUID(), mtgPdf.fileId, mtgPdf.storageKey, mtgPdf.generation, mtgPdf.sha256, ownerA],
      );
      mtgEnvId = mtgRes.rows[0]!.id;
      await mtgClient.query('COMMIT');
    } catch (err) {
      await mtgClient.query('ROLLBACK');
      throw err;
    } finally {
      mtgClient.release();
    }

    // Non-reader member gets 404 (no existence oracle).
    await expect(
      runtime.execute(
        'sign.template.create_from_envelope',
        { envelopeId: mtgEnvId },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_ENVELOPE_NOT_FOUND', status: 404 });

    // Authorized reader (ownerA) still gets 403 so confidential minutes cannot leak into org-wide templates.
    await expect(
      runtime.execute(
        'sign.template.create_from_envelope',
        { envelopeId: mtgEnvId },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_FORBIDDEN', status: 403 });
  });

  it('strips 2-char (An, Lý) and non-Latin (李明) signer names without corrupting longer words and keeps stripped-condition templates in draft (#12234)', async () => {
    const pdf = await ingestPdf(ownerA, orgA, 'short-nonlatin-pii');
    const env = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: 'Hop dong cua An, Ly va 李明',
        sourceKind: 'standalone',
        sourceFileId: pdf.fileId,
        routingMode: 'sequential',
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
        pages: [{ page: 1, text: 'Trang 1 hop dong' }],
      },
      { actor: asWorker, orgId: orgA },
    );

    const signerAn = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: env.envelopeId,
        routingOrder: 1,
        signerRole: 'signer',
        roleLabel: 'An',
        name: 'An',
        email: 'an@example.com',
        deliveryMode: 'link',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const signerLy = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: env.envelopeId,
        routingOrder: 2,
        signerRole: 'signer',
        roleLabel: 'Lý',
        name: 'Lý',
        email: 'ly@example.com',
        deliveryMode: 'link',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const signerCjk = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: env.envelopeId,
        routingOrder: 3,
        signerRole: 'signer',
        roleLabel: '李 明',
        name: '李 明',
        email: 'liming@example.com',
        deliveryMode: 'link',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const signerJohn = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: env.envelopeId,
        routingOrder: 4,
        signerRole: 'signer',
        roleLabel: 'John Smith',
        name: 'John Smith',
        email: 'john@example.com',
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
            signerId: signerAn.signerId,
            fieldType: 'signature',
            fieldKey: 'chu_ky_an',
            label: 'Chữ ký An',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.7,
            wNorm: 0.2,
            hNorm: 0.08,
            required: true,
            proposedByAi: false,
          },
          {
            signerId: signerLy.signerId,
            fieldType: 'signature',
            fieldKey: 'chu_ky_ly',
            label: 'Chữ ký Lý',
            pageNumber: 1,
            xNorm: 0.35,
            yNorm: 0.7,
            wNorm: 0.2,
            hNorm: 0.08,
            required: true,
            proposedByAi: false,
          },
          {
            signerId: signerCjk.signerId,
            fieldType: 'signature',
            fieldKey: 'party_c_sig',
            label: '李明签名',
            pageNumber: 1,
            xNorm: 0.6,
            yNorm: 0.7,
            wNorm: 0.2,
            hNorm: 0.08,
            required: true,
            proposedByAi: false,
          },
          {
            signerId: signerJohn.signerId,
            fieldType: 'signature',
            fieldKey: 'party_d_sig',
            label: 'John Smith签名',
            pageNumber: 1,
            xNorm: 0.6,
            yNorm: 0.8,
            wNorm: 0.2,
            hNorm: 0.08,
            required: true,
            proposedByAi: false,
          },
          {
            signerId: signerJohn.signerId,
            fieldType: 'text',
            fieldKey: 'contact_ref',
            label: 'john@example.com签名',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.8,
            wNorm: 0.3,
            hNorm: 0.05,
            required: false,
            proposedByAi: false,
          },
          {
            signerId: signerAn.signerId,
            fieldType: 'text',
            fieldKey: 'payment_note',
            label: 'Thanh toán định kỳ',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.3,
            wNorm: 0.3,
            hNorm: 0.05,
            required: false,
            proposedByAi: false,
            validation: { preset: 'custom', minLength: 1, maxLength: 100, hint: 'Annual monthly fee' },
          },
          {
            signerId: signerAn.signerId,
            fieldType: 'dropdown',
            fieldKey: 'plan_choice',
            label: 'Gói dịch vụ',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.4,
            wNorm: 0.3,
            hNorm: 0.05,
            required: true,
            proposedByAi: false,
            options: ['Bản tiêu chuẩn', 'Gói An', 'Gói Lý', 'Gói 李明'],
          },
          {
            signerId: signerAn.signerId,
            fieldType: 'text',
            fieldKey: 'vip_clause',
            label: 'Điều khoản bổ sung',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.5,
            wNorm: 0.3,
            hNorm: 0.05,
            required: false,
            proposedByAi: false,
            condition: {
              mode: 'all',
              rules: [{ fieldKey: 'payment_note', op: 'equals', value: 'An' }],
            },
          },
          {
            signerId: signerAn.signerId,
            fieldType: 'text',
            fieldKey: 'partial_cond_clause',
            label: 'Điều khoản lọc một phần',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.6,
            wNorm: 0.3,
            hNorm: 0.05,
            required: false,
            proposedByAi: false,
            condition: {
              mode: 'all',
              rules: [
                { fieldKey: 'plan_choice', op: 'equals', value: 'Bản tiêu chuẩn' },
                { fieldKey: 'payment_note', op: 'equals', value: 'An' },
              ],
            },
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const created = await runtime.execute<{
      templateId: string;
      status: string;
      strippedPii: true;
    }>(
      'sign.template.create_from_envelope',
      { envelopeId: env.envelopeId },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // Stripped signer-specific visibility condition keeps template in draft.
    expect(created.status).toBe('draft');
    expect(created.strippedPii).toBe(true);

    const detail = await runtime.query<{
      template: { id: string; status: string };
      fields: Array<{
        fieldKey: string | null;
        label: string | null;
        options?: string[] | null;
        condition?: { mode: string; rules: Array<{ fieldKey: string; op: string; value?: string }> } | null;
        validation?: { hint?: string } | null;
      }>;
    }>('sign.template.get', { templateId: created.templateId }, { actor: asUser(ownerA), orgId: orgA });

    expect(detail.template.status).toBe('draft');

    const serialized = JSON.stringify(detail);
    expect(serialized).not.toContain('Chữ ký An');
    expect(serialized).not.toContain('chu_ky_an');
    expect(serialized).not.toContain('Chữ ký Lý');
    expect(serialized).not.toContain('chu_ky_ly');
    expect(serialized).not.toContain('李明');
    expect(serialized).not.toContain('John Smith');
    expect(serialized).not.toContain('john@example.com');
    expect(serialized).not.toContain('Gói An');
    expect(serialized).not.toContain('Gói Lý');

    // Unrelated longer words containing 'an' or 'ly' remain intact.
    const paymentField = detail.fields.find((f) => f.fieldKey === 'payment_note');
    expect(paymentField?.label).toBe('Thanh toán định kỳ');
    expect(paymentField?.validation?.hint).toBe('Annual monthly fee');

    const planField = detail.fields.find((f) => f.fieldKey === 'plan_choice');
    expect(planField?.options).toEqual(['Bản tiêu chuẩn', 'Lựa chọn 1', 'Lựa chọn 2', 'Lựa chọn 3']);

    const vipField = detail.fields.find((f) => f.fieldKey === 'vip_clause');
    expect(vipField?.condition ?? null).toBeNull();

    const partialCondField = detail.fields.find((f) => f.fieldKey === 'partial_cond_clause');
    expect(partialCondField?.condition).toEqual({
      mode: 'all',
      rules: [{ fieldKey: 'plan_choice', op: 'equals', value: 'Bản tiêu chuẩn' }],
    });

    // Also verify partial-only condition stripping (without any fully-stripped condition) keeps template in draft.
    const partialEnv = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: 'Partial condition draft test',
        sourceKind: 'standalone',
        sourceFileId: pdf.fileId,
        routingMode: 'parallel',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: partialEnv.envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        pages: [{ page: 1, text: 'Trang 1' }],
      },
      { actor: asWorker, orgId: orgA },
    );
    const partialSigner = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: partialEnv.envelopeId,
        routingOrder: 1,
        signerRole: 'signer',
        roleLabel: 'An',
        name: 'An',
        deliveryMode: 'link',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await runtime.execute(
      'sign.field.set',
      {
        envelopeId: partialEnv.envelopeId,
        fields: [
          {
            signerId: partialSigner.signerId,
            fieldType: 'dropdown',
            fieldKey: 'tier',
            label: 'Gói',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.2,
            wNorm: 0.3,
            hNorm: 0.05,
            required: true,
            proposedByAi: false,
            options: ['VIP', 'Standard'],
          },
          {
            signerId: partialSigner.signerId,
            fieldType: 'text',
            fieldKey: 'signer_alias',
            label: 'Ghi chú',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.3,
            wNorm: 0.3,
            hNorm: 0.05,
            required: false,
            proposedByAi: false,
          },
          {
            signerId: partialSigner.signerId,
            fieldType: 'text',
            fieldKey: 'scoped_clause',
            label: 'Điều khoản VIP',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.4,
            wNorm: 0.3,
            hNorm: 0.05,
            required: false,
            proposedByAi: false,
            condition: {
              mode: 'all',
              rules: [
                { fieldKey: 'tier', op: 'equals', value: 'VIP' },
                { fieldKey: 'signer_alias', op: 'equals', value: 'An' },
              ],
            },
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const partialTpl = await runtime.execute<{ templateId: string; status: string }>(
      'sign.template.create_from_envelope',
      { envelopeId: partialEnv.envelopeId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(partialTpl.status).toBe('draft');
  });

  it('fails closed when envelope ancestor lineage exceeds the 8-level inspection depth (#12234)', async () => {
    const pdf = await ingestPdf(ownerA, orgA, 'deep-lineage-chain');
    const chainIds: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const parentId = i === 0 ? null : chainIds[i - 1]!;
      const res = await adminPool!.query<{ id: string }>(
        `INSERT INTO ludy_sign.envelope (
           org_id, title, status, routing_mode, source_kind, parent_envelope_id, relationship_kind,
           source_file_id, source_storage_key, source_generation, source_sha256,
           inspect_status, created_by
         )
         VALUES (
           $1::uuid, $2, 'draft', 'parallel', 'standalone', $3::uuid,
           CASE WHEN $3::uuid IS NULL THEN NULL ELSE 'renewal' END,
           $4::uuid, $5, $6, $7,
           'passed', $8::uuid
         )
         RETURNING id`,
        [orgA, `Lineage Node ${i}`, parentId, pdf.fileId, pdf.storageKey, pdf.generation, pdf.sha256, ownerA],
      );
      chainIds.push(res.rows[0]!.id);
    }

    const leafEnvelopeId = chainIds[chainIds.length - 1]!;
    await expect(
      runtime.execute(
        'sign.template.create_from_envelope',
        { envelopeId: leafEnvelopeId },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_ENVELOPE_LINEAGE_DEPTH_EXCEEDED', status: 409 });
  });
});
