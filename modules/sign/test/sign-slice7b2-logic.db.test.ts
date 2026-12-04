// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Slice 7b-2 (#5695):
//   - Field key, condition_json, and formula_json validation & persistence in sign.field.set & sign.template.fields_set
//   - Template copying across all 4 instantiation paths: instantiate, public_direct_start, public_hub_start, api_key_create_draft_from_template
//   - Sequential cross-signer dependency scoping in ludy_sign.public_record_view and ludy_sign.public_submit_context
//   - Conditionally hidden required=true fields bypassed cleanly during submit and omitted from PDF sealing
//   - Server-computed decimal.js formula formatting persisted and sealed into PDF text values
//   - sign.ai.logic_source deterministic read contract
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
import { evaluateSignFieldLogic } from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import {
  buildPdfSealFields,
  generateRawSigningToken,
  hashSigningToken,
  signAiQueries,
  signCommands,
  signManifest,
  signQueries,
  type SignFieldForSeal,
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

function makePngBase64(width = 120, height = 40): string {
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

suite('eSign Slice 7b-2 conditional fields and decimal.js formulas (#5695)', () => {
  const dbName = `ludy_test_sign_7b2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;

  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgA = '';
  let orgASlug = '';
  let ownerA = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asSystem = (component: string) => ({ type: 'system' as const, component });

  async function ingestPdf(actorUserId: string, orgId: string, tag: string): Promise<{ fileId: string; sha256: string }> {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-7b2-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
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
      { actor: asUser(actorUserId), orgId },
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
    await setRolePasswords(adminUrl, { ludy_app: '7b2-app-pw', ludy_worker: '7b2-worker-pw' });

    const loginUrl = (user: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = pw;
      return u.toString();
    };

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: loginUrl('ludy_app', '7b2-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: loginUrl('ludy_worker', '7b2-worker-pw'), max: 3 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: [...signQueries, ...signAiQueries] });

    workerRuntime = new Runtime(workerDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: [...signQueries, ...signAiQueries] });

    ownerA = await upsertIdentity(appDb, {
      issuer: 'sign-7b2',
      subject: 'owner-a',
      email: 'ownera@sign-7b2.test',
      name: 'Owner A',
    });

    const createdOrg = await createOrg(runtime, asUser(ownerA), 'Cong ty TNHH Slice 7b2');
    orgA = createdOrg.orgId;
    const slugRow = await adminPool.query<{ slug: string }>(
      'SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1::uuid',
      [orgA],
    );
    orgASlug = slugRow.rows[0]!.slug;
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

  it('copies fieldKey, condition, and formula across instantiate, public_direct_start, public_hub_start, and api_key_create_draft_from_template', async () => {
    const file = await ingestPdf(ownerA, orgA, 'tpl-all-4-paths');

    // 1. Single-role active template (for direct link & public hub & API key)
    const directTpl = await runtime.execute<{ templateId: string }>(
      'sign.template.create',
      { title: 'Bao gia co VAT', routingMode: 'parallel', sourceFileId: file.fileId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await workerRuntime.execute(
      'sign.template.inspect_complete',
      {
        templateId: directTpl.templateId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );
    await runtime.execute(
      'sign.template.roles_set',
      {
        templateId: directTpl.templateId,
        roles: [
          {
            roleKey: 'khach_hang',
            signerRole: 'signer',
            roleLabel: 'Khach hang',
            routingOrder: 1,
            deliveryMode: 'link',
            requireEmailOtp: false,
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const vatFormula = { expression: 'VAT(don_gia * so_luong, 8)', decimals: 0 as const, currency: 'VND' as const };
    const mstCondition = {
      mode: 'all' as const,
      rules: [{ fieldKey: 'xuat_hoa_don', op: 'is_checked' as const }],
    };

    await runtime.execute(
      'sign.template.fields_set',
      {
        templateId: directTpl.templateId,
        fields: [
          {
            roleKey: 'khach_hang',
            fieldType: 'number',
            fieldKey: 'don_gia',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.2,
            wNorm: 0.2,
            hNorm: 0.04,
            label: 'Don gia',
            required: true,
          },
          {
            roleKey: 'khach_hang',
            fieldType: 'number',
            fieldKey: 'so_luong',
            pageNumber: 1,
            xNorm: 0.35,
            yNorm: 0.2,
            wNorm: 0.15,
            hNorm: 0.04,
            label: 'So luong',
            required: true,
          },
          {
            roleKey: 'khach_hang',
            fieldType: 'checkbox',
            fieldKey: 'xuat_hoa_don',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.3,
            wNorm: 0.04,
            hNorm: 0.04,
            label: 'Xuat hoa don',
            required: false,
          },
          {
            roleKey: 'khach_hang',
            fieldType: 'text',
            fieldKey: 'ma_so_thue',
            condition: mstCondition,
            pageNumber: 1,
            xNorm: 0.2,
            yNorm: 0.3,
            wNorm: 0.25,
            hNorm: 0.04,
            label: 'Ma so thue',
            required: true,
          },
          {
            roleKey: 'khach_hang',
            fieldType: 'formula',
            fieldKey: 'tien_vat',
            formula: vatFormula,
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.4,
            wNorm: 0.25,
            hNorm: 0.04,
            label: 'Tien VAT 8%',
            required: false,
          },
          {
            roleKey: 'khach_hang',
            fieldType: 'signature',
            fieldKey: 'chu_ky_khach',
            pageNumber: 1,
            xNorm: 0.6,
            yNorm: 0.7,
            wNorm: 0.25,
            hNorm: 0.08,
            required: true,
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    await runtime.execute(
      'sign.template.update',
      { templateId: directTpl.templateId, status: 'active' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const directCfg = await runtime.execute<{ token: string | null }>(
      'sign.template.direct_link_set',
      {
        templateId: directTpl.templateId,
        enabled: true,
        requireEmailOtp: false,
        listedOnPublicHub: true,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(directCfg.token).toBeTruthy();

    // Path 1: sign.template.instantiate
    const inst1 = await runtime.execute<{ envelopeId: string }>(
      'sign.template.instantiate',
      {
        templateId: directTpl.templateId,
        autoSend: false,
        recipients: [{ roleKey: 'khach_hang', name: 'Cong ty Khach' }],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const detail1 = await runtime.query<{
      fields: Array<{ fieldKey: string | null; condition: unknown; formula: unknown }>;
    }>('sign.envelope.get', { envelopeId: inst1.envelopeId }, { actor: asUser(ownerA), orgId: orgA });
    expect(detail1.fields.find((f) => f.fieldKey === 'ma_so_thue')?.condition).toEqual(mstCondition);
    expect(detail1.fields.find((f) => f.fieldKey === 'tien_vat')?.formula).toEqual(vatFormula);

    // Path 2: ludy_sign.public_direct_start
    const directSigningTokenHash = hashSigningToken(generateRawSigningToken());
    const directStarted = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { envelopeId: string } }>`
        SELECT ludy_sign.public_direct_start(
          ${hashSigningToken(directCfg.token!)},
          'Khach Direct',
          'khach.direct@sign-7b2.test',
          NULL,
          ${directSigningTokenHash},
          NULL,
          'Test/1.0'
        ) AS v
      `.execute(db);
      return rows[0]!.v;
    });
    const detail2 = await runtime.query<{
      fields: Array<{ fieldKey: string | null; condition: unknown; formula: unknown }>;
    }>('sign.envelope.get', { envelopeId: directStarted.envelopeId }, { actor: asUser(ownerA), orgId: orgA });
    expect(detail2.fields.find((f) => f.fieldKey === 'ma_so_thue')?.condition).toEqual(mstCondition);
    expect(detail2.fields.find((f) => f.fieldKey === 'tien_vat')?.formula).toEqual(vatFormula);

    // Path 3: ludy_sign.public_hub_start
    const hubSigningTokenHash = hashSigningToken(generateRawSigningToken());
    const hubStarted = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { envelopeId: string } }>`
        SELECT ludy_sign.public_hub_start(
          ${orgASlug},
          ${directTpl.templateId}::uuid,
          'Khach Hub',
          'khach.hub@sign-7b2.test',
          NULL,
          ${hubSigningTokenHash},
          NULL,
          'Test/1.0'
        ) AS v
      `.execute(db);
      return rows[0]!.v;
    });
    const detail3 = await runtime.query<{
      fields: Array<{ fieldKey: string | null; condition: unknown; formula: unknown }>;
    }>('sign.envelope.get', { envelopeId: hubStarted.envelopeId }, { actor: asUser(ownerA), orgId: orgA });
    expect(detail3.fields.find((f) => f.fieldKey === 'ma_so_thue')?.condition).toEqual(mstCondition);
    expect(detail3.fields.find((f) => f.fieldKey === 'tien_vat')?.formula).toEqual(vatFormula);

    // Path 4: ludy_sign.api_key_create_draft_from_template
    const apiSecret = `ludy_sk_${randomUUID().replaceAll('-', '')}`;
    const apiKeySha = sha256Hex(apiSecret);
    await runtime.execute(
      'sign.api_key.create',
      {
        name: 'CI Slice 7b2 test key',
        keyPrefix: apiSecret.slice(0, 16),
        keySha256: apiKeySha,
        scopes: ['sign:draft'],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const apiCreated = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string; id: string } }>`
        SELECT ludy_sign.api_key_create_draft_from_template(
          ${apiKeySha},
          ${directTpl.templateId}::uuid,
          'Draft tu API Key',
          NULL,
          NULL,
          NULL,
          NULL,
          ${JSON.stringify([{ roleKey: 'khach_hang', name: 'Khach API' }])}::jsonb,
          NULL,
          NULL,
          'Test/1.0'
        ) AS v
      `.execute(db);
      return rows[0]!.v;
    });
    expect(apiCreated.status).toBe('ok');
    const detail4 = await runtime.query<{
      fields: Array<{ fieldKey: string | null; condition: unknown; formula: unknown }>;
    }>('sign.envelope.get', { envelopeId: apiCreated.id }, { actor: asUser(ownerA), orgId: orgA });
    expect(detail4.fields.find((f) => f.fieldKey === 'ma_so_thue')?.condition).toEqual(mstCondition);
    expect(detail4.fields.find((f) => f.fieldKey === 'tien_vat')?.formula).toEqual(vatFormula);
  });

  it('evaluates sequential cross-signer deps, skips hidden required fields in sealing, seals formatted formulas, and serves sign.ai.logic_source', async () => {
    const file = await ingestPdf(ownerA, orgA, 'seq-logic-flow');
    const created = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'Hop dong dich vu co VAT', sourceFileId: file.fileId, routingMode: 'sequential' },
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
      { actor: asSystem('sign-worker'), orgId: orgA },
    );

    const s1 = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: created.envelopeId,
        routingOrder: 1,
        signerRole: 'signer',
        name: 'Ben A Lap gia',
        email: 'bena@sign-7b2.test',
        deliveryMode: 'link',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const s2 = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: created.envelopeId,
        routingOrder: 2,
        signerRole: 'signer',
        name: 'Ben B Xac nhan',
        email: 'benb@sign-7b2.test',
        deliveryMode: 'link',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    await runtime.execute<{ fieldIds: string[] }>(
      'sign.field.set',
      {
        envelopeId: created.envelopeId,
        fields: [
          {
            signerId: s1.signerId,
            fieldType: 'number',
            fieldKey: 'tam_tinh',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.2,
            wNorm: 0.2,
            hNorm: 0.04,
            label: 'Tam tinh',
            required: true,
          },
          {
            signerId: s1.signerId,
            fieldType: 'text',
            fieldKey: 'pii_noi_bo',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.25,
            wNorm: 0.2,
            hNorm: 0.04,
            label: 'Ghi chu noi bo Ben A',
            required: false,
          },
          {
            signerId: s1.signerId,
            fieldType: 'signature',
            fieldKey: 'chu_ky_a',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.7,
            wNorm: 0.25,
            hNorm: 0.08,
            required: true,
          },
          {
            signerId: s2.signerId,
            fieldType: 'checkbox',
            fieldKey: 'can_hoa_don',
            pageNumber: 1,
            xNorm: 0.5,
            yNorm: 0.2,
            wNorm: 0.04,
            hNorm: 0.04,
            label: 'Can xuat hoa don',
            required: false,
          },
          {
            signerId: s2.signerId,
            fieldType: 'text',
            fieldKey: 'ma_so_thue',
            condition: { mode: 'all', rules: [{ fieldKey: 'can_hoa_don', op: 'is_checked' }] },
            pageNumber: 1,
            xNorm: 0.5,
            yNorm: 0.28,
            wNorm: 0.25,
            hNorm: 0.04,
            label: 'Ma so thue (bat buoc neu xuat HD)',
            required: true,
          },
          {
            signerId: s2.signerId,
            fieldType: 'formula',
            fieldKey: 'tong_thanh_toan',
            formula: { expression: 'tam_tinh + VAT(tam_tinh, 8)', decimals: 0, currency: 'VND' },
            pageNumber: 1,
            xNorm: 0.5,
            yNorm: 0.36,
            wNorm: 0.28,
            hNorm: 0.04,
            label: 'Tong thanh toan',
            required: false,
          },
          {
            signerId: s2.signerId,
            fieldType: 'signature',
            fieldKey: 'chu_ky_b',
            pageNumber: 1,
            xNorm: 0.5,
            yNorm: 0.7,
            wNorm: 0.25,
            hNorm: 0.08,
            required: true,
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const setRes = await runtime.query<{
      fields: Array<{ id: string; fieldKey: string | null; fieldType: string }>;
    }>('sign.envelope.get', { envelopeId: created.envelopeId }, { actor: asUser(ownerA), orgId: orgA });

    // Check sign.ai.logic_source read contract
    const logicSource = await runtime.query<{
      routingMode: string;
      fields: Array<{ fieldKey: string | null }>;
    }>('sign.ai.logic_source', { envelopeId: created.envelopeId }, { actor: asUser(ownerA), orgId: orgA });
    expect(logicSource.routingMode).toBe('sequential');
    expect(logicSource.fields.some((f) => f.fieldKey === 'tam_tinh')).toBe(true);

    // Rejects invalid cycle on save
    await expect(
      runtime.execute(
        'sign.field.set',
        {
          envelopeId: created.envelopeId,
          fields: [
            {
              signerId: s1.signerId,
              fieldType: 'formula',
              fieldKey: 'a',
              formula: { expression: 'b + 1', decimals: 0, currency: 'VND' },
              pageNumber: 1,
              xNorm: 0.1,
              yNorm: 0.2,
              wNorm: 0.2,
              hNorm: 0.04,
            },
            {
              signerId: s1.signerId,
              fieldType: 'formula',
              fieldKey: 'b',
              formula: { expression: 'a + 1', decimals: 0, currency: 'VND' },
              pageNumber: 1,
              xNorm: 0.1,
              yNorm: 0.3,
              wNorm: 0.2,
              hNorm: 0.04,
            },
            {
              signerId: s1.signerId,
              fieldType: 'signature',
              pageNumber: 1,
              xNorm: 0.1,
              yNorm: 0.7,
              wNorm: 0.25,
              hNorm: 0.08,
            },
          ],
        },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toThrow(/cyclic|circular|cycle/i);

    const sent = await runtime.execute<{
      links: Array<{ signerId: string; token: string }>;
    }>(
      'sign.envelope.send',
      { envelopeId: created.envelopeId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const token1Raw = sent.links.find((l) => l.signerId === s1.signerId)!.token;

    // Signer 1 fills tam_tinh = 10000000 and pii_noi_bo = 'SECRET-A'
    const fTamTinh = setRes.fields.find((f) => f.fieldKey === 'tam_tinh')!.id;
    const fPiiA = setRes.fields.find((f) => f.fieldKey === 'pii_noi_bo')!.id;
    const fSigA = setRes.fields.find((f) => f.fieldKey === 'chu_ky_a')!.id;

    const ctx1 = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { dependencyHash: string } }>`
        SELECT ludy_sign.public_submit_context(${hashSigningToken(token1Raw)}) AS v
      `.execute(db);
      return rows[0]!.v;
    });

    await runtime.orgless(async (db) => {
      await sql`
        SELECT ludy_sign.public_submit_evaluated(
          ${hashSigningToken(token1Raw)},
          true,
          'draw',
          NULL,
          ${JSON.stringify([
            { fieldId: fTamTinh, valueText: '10000000' },
            { fieldId: fPiiA, valueText: 'SECRET-A' },
            { fieldId: fSigA, signaturePngBase64: VALID_PNG_BASE64 },
          ])}::jsonb,
          NULL,
          'Test/1.0',
          ${DEFAULT_MESSAGE_ID_DOMAIN},
          ${JSON.stringify({ dependencyHash: ctx1.dependencyHash, hiddenFieldIds: [], computedFormulas: {} })}::jsonb
        )
      `.execute(db);
    });

    const link2 = await runtime.execute<{ token: string }>(
      'sign.signer.create_link',
      { envelopeId: created.envelopeId, signerId: s2.signerId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const token2Raw = link2.token;

    // Signer 2 opens public_record_view -> sees ONLY referenced dependencyValue ('tam_tinh'), NEVER 'pii_noi_bo'!
    const view2 = await runtime.orgless(async (db) => {
      const { rows } = await sql<{
        v: {
          state: string;
          dependencyValues?: Record<string, { valueText: string | null }>;
          fields: Array<{
            id: string;
            fieldKey: string | null;
            fieldType: string;
            required: boolean;
            condition: unknown;
            formula: unknown;
          }>;
        };
      }>`
        SELECT ludy_sign.public_record_view(${hashSigningToken(token2Raw)}, NULL, 'Test/1.0') AS v
      `.execute(db);
      return rows[0]!.v;
    });

    expect(view2.state).toBe('ready');
    expect(view2.dependencyValues?.tam_tinh?.valueText).toBe('10000000');
    expect(view2.dependencyValues?.pii_noi_bo).toBeUndefined();

    // Signer 2 leaves can_hoa_don unchecked -> ma_so_thue (required=true) is hidden, tong_thanh_toan = 10800000
    const ctx2 = await runtime.orgless(async (db) => {
      const { rows } = await sql<{
        v: {
          dependencyHash: string;
          dependencyValues: Record<string, { valueText: string | null; valueChecked: boolean | null; fieldType: string; filled: boolean }>;
          fields: Array<{
            id: string;
            fieldKey: string | null;
            fieldType: string;
            required: boolean;
            condition: unknown;
            formula: unknown;
          }>;
        };
      }>`
        SELECT ludy_sign.public_submit_context(${hashSigningToken(token2Raw)}) AS v
      `.execute(db);
      return rows[0]!.v;
    });

    const fCanHd = setRes.fields.find((f) => f.fieldKey === 'can_hoa_don')!.id;
    const fSigB = setRes.fields.find((f) => f.fieldKey === 'chu_ky_b')!.id;

    const eval2 = evaluateSignFieldLogic({
      Decimal,
      fields: ctx2.fields.map((f) => ({
        id: f.id,
        fieldKey: f.fieldKey,
        fieldType: f.fieldType,
        required: f.required,
        condition: f.condition as never,
        formula: f.formula as never,
      })),
      answers: {
        [fCanHd]: { valueChecked: false },
        [fSigB]: { signaturePngBase64: VALID_PNG_BASE64 },
      },
      dependencyValues: ctx2.dependencyValues,
    });
    expect(eval2.hiddenFieldIds).toHaveLength(1);
    expect(eval2.computedFormulas[setRes.fields.find((f) => f.fieldKey === 'tong_thanh_toan')!.id]).toBe('10800000');

    await runtime.orgless(async (db) => {
      await sql`
        SELECT ludy_sign.public_submit_evaluated(
          ${hashSigningToken(token2Raw)},
          true,
          'draw',
          NULL,
          ${JSON.stringify([
            { fieldId: fCanHd, valueChecked: false },
            { fieldId: fSigB, signaturePngBase64: VALID_PNG_BASE64 },
          ])}::jsonb,
          NULL,
          'Test/1.0',
          ${DEFAULT_MESSAGE_ID_DOMAIN},
          ${JSON.stringify({
            dependencyHash: ctx2.dependencyHash,
            hiddenFieldIds: eval2.hiddenFieldIds,
            computedFormulas: eval2.computedFormulas,
          })}::jsonb
        )
      `.execute(db);
    });

    // Sealing payload check via worker query sign.envelope.seal_job_data -> omits hidden ma_so_thue, formats formula VND
    const sealData = await workerRuntime.query<{
      fields: SignFieldForSeal[];
    } | null>(
      'sign.envelope.seal_job_data',
      { envelopeId: created.envelopeId },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );
    expect(sealData).not.toBeNull();
    const pdfFields = buildPdfSealFields(1, sealData!.fields);
    const texts = pdfFields.filter((f) => f.type === 'text').map((f) => f.text);
    expect(texts).toContain('10,800,000 VND');
    expect(texts).toContain('10,000,000');
  });
});
