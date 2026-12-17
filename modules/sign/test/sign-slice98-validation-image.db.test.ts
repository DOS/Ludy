// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL integration tests for eSign Wave 33C / Slice 98 (#9616):
//   - ludy_sign.is_valid_text_validation(jsonb) CHECK constraint on field & template_field
//   - field_type = 'image' storage, 700000 base64 char limit on image vs 360000 on signature
//   - public_record_view & public_submit_context project validation_json
//   - public_submit_evaluated validates & persists image PNGs
//   - buildPdfSealFields maps image fields to pdf_seal 'image' variant
import { deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, contentGeneration, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import {
  buildPdfSealFields,
  hashSigningToken,
  pngCrc32,
  signCommands,
  signManifest,
  signQueries,
  validatePngBase64,
} from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function makeSyntheticMst(nineDigits: string): string {
  const weights = [31, 29, 23, 19, 17, 13, 7, 5, 3];
  let sum = 0;
  for (let i = 0; i < 9; i += 1) {
    sum += (nineDigits.charCodeAt(i) - 48) * weights[i]!;
  }
  return `${nineDigits}${10 - (sum % 11)}`;
}

function makePngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.byteLength, 0);
  const body = Buffer.concat([typeBytes, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(pngCrc32(body, 0, body.length), 0);
  return Buffer.concat([len, body, crc]);
}

function makeValidPngBase64(width = 32, height = 24): string {
  const magic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height, 0x80);
  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0;
  }
  return Buffer.concat([
    magic,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', deflateSync(raw)),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

suite('eSign Slice 98 validation_json & inline image field (#9616)', () => {
  const dbName = `ludy_test_sign_98_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let runtime: Runtime;
  let workerRuntime: Runtime;
  let orgId = '';
  let ownerId = '';

  const asOwner = () => ({ type: 'user' as const, userId: ownerId, aal: 'aal1' as const });
  const asWorker = { type: 'system' as const, component: 'sign.worker' };

  async function ingestPdf(tag: string) {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-98-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
    );
    const sha256 = sha256Hex(bytes);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${tag}.pdf`,
        contentType: 'application/pdf',
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey: fileKey(orgId, sha256),
        generation: contentGeneration(sha256),
        source: 'sign_document',
      },
      { actor: asOwner(), orgId },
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
    await setRolePasswords(adminUrl, { ludy_app: 's98-app-pw', ludy_worker: 's98-worker-pw' });

    const login = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };
    adminPool = createPool({ connectionString: adminUrl, max: 3 });
    appPool = createPool({ connectionString: login('ludy_app', 's98-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: login('ludy_worker', 's98-worker-pw'), max: 4 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });
    workerRuntime = new Runtime(workerDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerId = await upsertIdentity(appDb, {
      issuer: 's98',
      subject: 'owner98',
      email: 'owner98@example.com',
      name: 'Owner 98',
    });
    orgId = (await createOrg(runtime, asOwner(), 'Org 98')).orgId;
  }, 120_000);

  afterAll(async () => {
    await workerPool?.end();
    await appPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const cleanupPool = createPool({ connectionString: ADMIN, max: 1 });
      await cleanupPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await cleanupPool.end();
    }
  }, 60_000);

  it('enforces ludy_sign.is_valid_text_validation(jsonb) and rejects unknown keys', async () => {
    const res = await adminPool!.query<{ ok: boolean; bad_key: boolean; bad_range: boolean }>(`
      SELECT
        ludy_sign.is_valid_text_validation('{"preset":"vn_mst","minLength":10,"maxLength":14,"hint":"MST 10 so"}'::jsonb) AS ok,
        ludy_sign.is_valid_text_validation('{"preset":"none","regex":"^(a+)+$"}'::jsonb) AS bad_key,
        ludy_sign.is_valid_text_validation('{"preset":"digits_only","minLength":10,"maxLength":5}'::jsonb) AS bad_range
    `);
    expect(res.rows[0]).toEqual({ ok: true, bad_key: false, bad_range: false });
  });

  it('persists validation_json on text fields, projects it in public RPCs, and submits + seals inline image fields', async () => {
    const validMst = makeSyntheticMst('990000001');
    const { fileId } = await ingestPdf('slice98');
    const created = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'Slice 98 Envelope', sourceKind: 'standalone', sourceFileId: fileId, routingMode: 'parallel' },
      { actor: asOwner(), orgId },
    );
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: created.envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        pages: [{ page: 1, text: 'Slice 98 contract' }],
      },
      { actor: asWorker, orgId },
    );

    const signerRes = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: created.envelopeId,
        routingOrder: 1,
        signerRole: 'signer',
        roleLabel: 'Ben nhan',
        name: 'Tran Thi B',
        deliveryMode: 'link',
      },
      { actor: asOwner(), orgId },
    );

    const fieldSetRes = await runtime.execute<{ fieldIds: string[] }>(
      'sign.field.set',
      {
        envelopeId: created.envelopeId,
        fields: [
          {
            signerId: signerRes.signerId,
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.7,
            wNorm: 0.24,
            hNorm: 0.08,
            required: true,
            proposedByAi: false,
          },
          {
            signerId: signerRes.signerId,
            fieldType: 'text',
            fieldKey: 'tax_id',
            label: 'MST',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.2,
            wNorm: 0.24,
            hNorm: 0.05,
            required: true,
            proposedByAi: false,
            validation: { preset: 'vn_mst', minLength: 10, maxLength: 14, hint: 'Nhap MST' },
          },
          {
            signerId: signerRes.signerId,
            fieldType: 'image',
            fieldKey: 'site_photo',
            label: 'Anh hien truong',
            pageNumber: 1,
            xNorm: 0.5,
            yNorm: 0.2,
            wNorm: 0.25,
            hNorm: 0.18,
            required: true,
            proposedByAi: false,
          },
        ],
      },
      { actor: asOwner(), orgId },
    );
    const [sigFieldId, textFieldId, imgFieldId] = fieldSetRes.fieldIds;

    const detail = await runtime.query<{
      fields: Array<{ id: string; fieldType: string; validation?: { preset: string } | null }>;
    }>('sign.envelope.detail', { envelopeId: created.envelopeId }, { actor: asOwner(), orgId });
    const textField = detail.fields.find((f) => f.id === textFieldId);
    expect(textField?.validation?.preset).toBe('vn_mst');
    expect(detail.fields.find((f) => f.id === imgFieldId)?.fieldType).toBe('image');

    const sent = await runtime.execute<{ links: Array<{ signerId: string; token: string }> }>(
      'sign.envelope.send',
      { envelopeId: created.envelopeId },
      { actor: asOwner(), orgId },
    );
    const rawToken = sent.links[0]!.token;
    const tokenHash = hashSigningToken(rawToken);

    const view = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ view: { state: string; fields: Array<{ id: string; validation?: { preset: string } | null }> } }>`
        SELECT ludy_sign.public_record_view(${tokenHash}, NULL, 'vitest') AS view
      `.execute(db);
      return rows[0]!.view;
    });
    expect(view.state).toBe('ready');
    expect(view.fields.find((f) => f.id === textFieldId)?.validation?.preset).toBe('vn_mst');

    const ctx = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ ctx: { status: string; fields: Array<{ id: string; fieldType: string; validation?: { preset: string } | null }> } }>`
        SELECT ludy_sign.public_submit_context(${tokenHash}) AS ctx
      `.execute(db);
      return rows[0]!.ctx;
    });
    expect(ctx.status).toBe('ready');
    expect(ctx.fields.find((f) => f.id === textFieldId)?.validation?.preset).toBe('vn_mst');
    expect(ctx.fields.find((f) => f.id === imgFieldId)?.fieldType).toBe('image');

    const sigPng = makeValidPngBase64(32, 24);
    const photoPng = makeValidPngBase64(64, 48);
    expect(validatePngBase64(photoPng, { maxBytes: 512 * 1024 }).width).toBe(64);

    // Missing required image field is rejected.
    const missingImg = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ res: { status: string; code?: string } }>`
        SELECT ludy_sign.public_submit_evaluated(
          ${tokenHash},
          true,
          'draw',
          NULL,
          ${JSON.stringify([
            { fieldId: sigFieldId, signaturePngBase64: sigPng },
            { fieldId: textFieldId, valueText: validMst },
          ])}::jsonb,
          NULL,
          'vitest',
          'crove.invalid',
          NULL
        ) AS res
      `.execute(db);
      return rows[0]!.res;
    });
    expect(missingImg.status).toBe('error');
    expect(missingImg.code).toBe('SIGN_FIELD_REQUIRED');

    // Providing valid image PNG succeeds and maps cleanly in buildPdfSealFields.
    const okSubmit = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ res: { status: string; completed?: boolean } }>`
        SELECT ludy_sign.public_submit_evaluated(
          ${tokenHash},
          true,
          'draw',
          NULL,
          ${JSON.stringify([
            { fieldId: sigFieldId, signaturePngBase64: sigPng },
            { fieldId: textFieldId, valueText: validMst },
            { fieldId: imgFieldId, signaturePngBase64: photoPng },
          ])}::jsonb,
          NULL,
          'vitest',
          'crove.invalid',
          NULL
        ) AS res
      `.execute(db);
      return rows[0]!.res;
    });
    expect(okSubmit.status).toBe('ok');
    expect(okSubmit.completed).toBe(true);

    const sealedFields = buildPdfSealFields(1, [
      {
        id: imgFieldId!,
        field_type: 'image',
        page_number: 1,
        x_norm: '0.500000',
        y_norm: '0.200000',
        w_norm: '0.250000',
        h_norm: '0.180000',
        font_size_pt: null,
        value_text: null,
        value_checked: null,
        signature_png_base64: photoPng,
        filled_at: new Date(),
        required: true,
        label: 'Anh hien truong',
      },
    ]);
    expect(sealedFields).toHaveLength(1);
    expect(sealedFields[0]).toMatchObject({ type: 'image', page: 1, imagePngBase64: photoPng });
  });
});
