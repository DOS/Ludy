// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Wave 23 Package B / Slice 84 (#8634):
//   - sign.envelope.field_responses extracts structured answers (text, number, formula, dropdown,
//     radio, checkbox, date, pricing_table grand total via Decimal) without exposing signature/initials PNG blobs
//   - Filters by templateId (genesis signing_event, bulk_send, template_direct_link), folderId, dateFrom/dateTo,
//     explicit envelopeIds, and enforces bounded envelope/column caps with truncated flags
//   - Enforces strict org_id RLS isolation plus hr_contract and meeting_minutes confidentiality filtering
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
import {
  evaluateSignPricingTable,
  serializeSignPricingTableComputed,
  type SignEnvelopeFieldResponsesResult,
  type SignPricingTableConfig,
} from '@ludy/kernel-contract';
import { Runtime, contentGeneration, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import { Decimal } from '@ludy/l10n-vn';
import { signCommands, signManifest, signQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SAMPLE_PRICING_CONFIG: SignPricingTableConfig = {
  currency: 'VND',
  vatRate: '10',
  packages: [
    { id: 'pkg_pro', name: 'Goi Chuyen Nghiep', unitPrice: '15000000', defaultSelected: true },
    { id: 'pkg_basic', name: 'Goi Co Ban', unitPrice: '8000000' },
  ],
  addons: [
    { id: 'addon_impl', name: 'Trien khai', unitPrice: '2000000', allowQuantity: true, minQty: 0, maxQty: 5 },
  ],
};

suite('eSign Slice 84 collected signer form & pricing responses on PostgreSQL 17 (#8634)', () => {
  const dbName = `ludy_test_sign_s84_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let runtime: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let memberA = '';
  let ownerB = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function ingestPdf(actorUserId: string, orgId: string, tag: string) {
    const bytes = Uint8Array.from(
      Buffer.from(
        `%PDF-1.4\n% sign-s84-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`,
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

  async function createEnvelope(
    actorUserId: string,
    orgId: string,
    title: string,
    sourceKind: 'standalone' | 'hr_contract' = 'standalone',
  ): Promise<{ envelopeId: string; fileId: string }> {
    const pdf = await ingestPdf(
      actorUserId,
      orgId,
      `${title.replace(/[^a-zA-Z0-9]+/g, '-')}-${randomUUID()}`,
    );
    const created = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title,
        routingMode: 'parallel',
        sourceKind,
        ...(sourceKind !== 'standalone' ? { sourceId: randomUUID() } : {}),
        sourceFileId: pdf.fileId,
      },
      { actor: asUser(actorUserId), orgId },
    );
    return { envelopeId: created.envelopeId, fileId: pdf.fileId };
  }

  async function insertTemplate(actorUserId: string, orgId: string, title: string): Promise<string> {
    const pdf = await ingestPdf(actorUserId, orgId, `tpl-${randomUUID()}`);
    const tplId = randomUUID();
    await adminReplica(
      `INSERT INTO ludy_sign.template (
         org_id, id, title, routing_mode, source_file_id, source_storage_key,
         source_generation, source_sha256, inspect_status, page_count, status, created_by
       ) VALUES ($1, $2, $3, 'parallel', $4, $5, $6, $7, 'passed', 1, 'active', $8)`,
      [orgId, tplId, title, pdf.fileId, pdf.storageKey, pdf.generation, pdf.sha256, actorUserId],
    );
    return tplId;
  }

  async function insertSigner(params: {
    orgId: string;
    envelopeId: string;
    name: string;
    email: string | null;
    roleKey?: string;
    roleLabel?: string;
    signerRole?: 'signer' | 'approver' | 'cc';
    routingOrder?: number;
    signedAt?: string | null;
  }): Promise<string> {
    const signerId = randomUUID();
    await adminReplica(
      `INSERT INTO ludy_sign.signer (
         org_id, id, envelope_id, role_key, routing_order, signer_role, role_label,
         delivery_mode, require_email_otp, name, email, status, signed_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'email', false, $8, $9, $10, $11)`,
      [
        params.orgId,
        signerId,
        params.envelopeId,
        params.roleKey ?? 'signer_b',
        params.routingOrder ?? 1,
        params.signerRole ?? 'signer',
        params.roleLabel ?? 'Khach hang',
        params.name,
        params.email,
        params.signedAt ? 'signed' : 'waiting',
        params.signedAt ?? null,
      ],
    );
    return signerId;
  }

  async function insertField(params: {
    orgId: string;
    envelopeId: string;
    signerId: string;
    fieldType: string;
    fieldKey?: string | null;
    label?: string | null;
    pageNumber?: number;
    yNorm?: string;
    required?: boolean;
    optionsJson?: unknown;
    formulaJson?: unknown;
    conditionJson?: unknown;
    valueText?: string | null;
    valueChecked?: boolean | null;
    signaturePngBase64?: string | null;
    filledAt?: string | null;
  }): Promise<string> {
    const fieldId = randomUUID();
    await adminReplica(
      `INSERT INTO ludy_sign.field (
         org_id, id, envelope_id, signer_id, field_type, field_key, label,
         page_number, x_norm, y_norm, w_norm, h_norm, required, proposed_by_ai,
         options_json, formula_json, condition_json, value_text, value_checked,
         signature_png_base64, filled_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7,
         $8, 0.1, $9::numeric, 0.25, 0.05, $10, false,
         $11::jsonb, $12::jsonb, $13::jsonb, $14, $15,
         $16, $17
       )`,
      [
        params.orgId,
        fieldId,
        params.envelopeId,
        params.signerId,
        params.fieldType,
        params.fieldKey ?? null,
        params.label ?? null,
        params.pageNumber ?? 1,
        params.yNorm ?? '0.200000',
        params.required ?? true,
        params.optionsJson !== undefined ? JSON.stringify(params.optionsJson) : null,
        params.formulaJson !== undefined ? JSON.stringify(params.formulaJson) : null,
        params.conditionJson !== undefined ? JSON.stringify(params.conditionJson) : null,
        params.valueText ?? null,
        params.valueChecked ?? null,
        params.signaturePngBase64 ?? null,
        params.filledAt ?? null,
      ],
    );
    return fieldId;
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 's84-app-pw', ludy_worker: 's84-worker-pw' });

    const login = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };
    adminPool = createPool({ connectionString: adminUrl, max: 3 });
    appPool = createPool({ connectionString: login('ludy_app', 's84-app-pw'), max: 6 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(appDb, {
      issuer: 's84',
      subject: 'ownerA',
      email: 'ownera@example.com',
      name: 'Nguyen Minh Anh',
    });
    memberA = await upsertIdentity(appDb, {
      issuer: 's84',
      subject: 'memberA',
      email: 'membera@example.com',
      name: 'Tran Bao Chau',
    });
    ownerB = await upsertIdentity(appDb, {
      issuer: 's84',
      subject: 'ownerB',
      email: 'ownerb@example.com',
      name: 'Le Quoc Bao',
    });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Org Sign S84 A')).orgId;
    orgB = (await createOrg(runtime, asUser(ownerB), 'Org Sign S84 B')).orgId;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1::uuid, $2::uuid, 'member')`,
      [orgA, memberA],
    );
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const rootPool = createPool({ connectionString: ADMIN, max: 1 });
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootPool.end();
    }
  });

  it('extracts completed signer form and Decimal pricing/formula answers without image blobs and enforces RLS + hr_contract + meeting_minutes visibility', async () => {
    const completedRecent = '2026-11-20T03:30:00.000Z';
    const completedOlder = '2026-10-05T08:15:00.000Z';
    const tplSalesId = await insertTemplate(ownerA, orgA, 'Mau Hop Dong Dich Vu');

    // Create folder in orgA
    const folderCreated = await runtime.execute<{ folderId: string }>(
      'sign.folder.create',
      { name: 'Khach hang Q4', color: 'emerald' },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // 1. Completed template envelope with all form field types + pricing_table + signature PNG blob
    const e1 = await createEnvelope(
      ownerA,
      orgA,
      '05/2026/HĐDV-ABC - Hop dong dich vu Cong ty Sao Mai',
    );
    await runtime.execute(
      'sign.envelope.folder_set',
      { envelopeId: e1.envelopeId, folderId: folderCreated.folderId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await adminReplica(
      `UPDATE ludy_sign.envelope
       SET status = 'completed',
           sent_at = '2026-11-19T02:00:00.000Z',
           completed_at = $3,
           certificate_code = 'CS-ABCD-1234-EFGH'
       WHERE org_id = $1 AND id = $2`,
      [orgA, e1.envelopeId, completedRecent],
    );
    await adminReplica(
      `UPDATE ludy_sign.signing_event
       SET payload_json = payload_json || $3::jsonb
       WHERE org_id = $1 AND envelope_id = $2 AND event_type = 'envelope_created'`,
      [orgA, e1.envelopeId, JSON.stringify({ templateId: tplSalesId })],
    );

    const s1 = await insertSigner({
      orgId: orgA,
      envelopeId: e1.envelopeId,
      name: 'Pham Thi Lan',
      email: 'lan@saomai.example',
      roleKey: 'ben_b',
      roleLabel: 'Dai dien Ben B',
      signedAt: completedRecent,
    });
    // CC recipient should never appear in signers summary
    await insertSigner({
      orgId: orgA,
      envelopeId: e1.envelopeId,
      name: 'Ke toan CC',
      email: 'cc@saomai.example',
      roleKey: 'cc_1',
      roleLabel: 'CC',
      signerRole: 'cc',
      routingOrder: 2,
    });

    const evalPricing = evaluateSignPricingTable(
      SAMPLE_PRICING_CONFIG,
      { packageId: 'pkg_pro', addons: { addon_impl: 2 } },
      Decimal,
    );
    expect(evalPricing.ok).toBe(true);
    const serializedPricing = evalPricing.ok
      ? serializeSignPricingTableComputed(evalPricing.result)
      : '';
    // 15,000,000 + 2 * 2,000,000 = 19,000,000; + 10% VAT (1,900,000) = 20,900,000
    expect(evalPricing.ok && evalPricing.result.grandTotal).toBe('20900000');

    await insertField({
      orgId: orgA,
      envelopeId: e1.envelopeId,
      signerId: s1,
      fieldType: 'text',
      fieldKey: 'ten_doanh_nghiep',
      label: 'Ten doanh nghiep',
      yNorm: '0.100000',
      valueText: 'Cong ty TNHH Sao Mai',
      filledAt: completedRecent,
    });
    await insertField({
      orgId: orgA,
      envelopeId: e1.envelopeId,
      signerId: s1,
      fieldType: 'number',
      fieldKey: 'so_thang',
      label: 'So thang thue',
      yNorm: '0.180000',
      valueText: '12',
      filledAt: completedRecent,
    });
    await insertField({
      orgId: orgA,
      envelopeId: e1.envelopeId,
      signerId: s1,
      fieldType: 'dropdown',
      fieldKey: 'chu_ky_tt',
      label: 'Chu ky thanh toan',
      yNorm: '0.260000',
      optionsJson: ['Theo quy', 'Theo nam'],
      valueText: 'Theo quy',
      filledAt: completedRecent,
    });
    await insertField({
      orgId: orgA,
      envelopeId: e1.envelopeId,
      signerId: s1,
      fieldType: 'radio',
      fieldKey: 'hinh_thuc_hd',
      label: 'Hinh thuc hoa don',
      yNorm: '0.340000',
      optionsJson: ['Hoa don VAT', 'Bien lai'],
      valueText: 'Hoa don VAT',
      filledAt: completedRecent,
    });
    await insertField({
      orgId: orgA,
      envelopeId: e1.envelopeId,
      signerId: s1,
      fieldType: 'checkbox',
      fieldKey: 'dong_y_dieu_khoan',
      label: 'Dong y dieu khoan bao mat',
      yNorm: '0.420000',
      valueChecked: true,
      filledAt: completedRecent,
    });
    await insertField({
      orgId: orgA,
      envelopeId: e1.envelopeId,
      signerId: s1,
      fieldType: 'date',
      fieldKey: 'ngay_hieu_luc',
      label: 'Ngay hieu luc',
      yNorm: '0.500000',
      valueText: '2026-12-01',
      filledAt: completedRecent,
    });
    await insertField({
      orgId: orgA,
      envelopeId: e1.envelopeId,
      signerId: s1,
      fieldType: 'pricing_table',
      fieldKey: 'bang_gia_goi',
      label: 'Bang gia dich vu',
      yNorm: '0.580000',
      optionsJson: SAMPLE_PRICING_CONFIG,
      valueText: serializedPricing,
      filledAt: completedRecent,
    });
    // Conditionally hidden unfilled field
    await insertField({
      orgId: orgA,
      envelopeId: e1.envelopeId,
      signerId: s1,
      fieldType: 'text',
      fieldKey: 'ghi_chu_ an',
      label: 'Ghi chu dieu kien',
      yNorm: '0.640000',
      required: false,
      conditionJson: { mode: 'all', rules: [{ fieldKey: 'ten_doanh_nghiep', op: 'is_empty' }] },
      valueText: null,
      filledAt: null,
    });
    // Signature & initials with base64 PNG must NEVER be exposed in field_responses
    const secretPngMarker = 'SECRET_SIGNATURE_PNG_BASE64_PAYLOAD_DO_NOT_EXPOSE';
    await insertField({
      orgId: orgA,
      envelopeId: e1.envelopeId,
      signerId: s1,
      fieldType: 'signature',
      fieldKey: 'chu_ky_ben_b',
      label: 'Chu ky',
      yNorm: '0.800000',
      signaturePngBase64: secretPngMarker,
      filledAt: completedRecent,
    });
    await insertField({
      orgId: orgA,
      envelopeId: e1.envelopeId,
      signerId: s1,
      fieldType: 'initials',
      label: 'Chu ky nhay',
      yNorm: '0.860000',
      signaturePngBase64: secretPngMarker,
      filledAt: completedRecent,
    });

    // 2. Second completed envelope using formula fields (subtotal -> grand_total sink formula, no double count)
    const e2 = await createEnvelope(memberA, orgA, '06/2026/HĐMB - Don dat hang Thiet bi');
    await adminReplica(
      `UPDATE ludy_sign.envelope
       SET status = 'completed',
           sent_at = '2026-10-04T02:00:00.000Z',
           completed_at = $3
       WHERE org_id = $1 AND id = $2`,
      [orgA, e2.envelopeId, completedOlder],
    );
    const s2 = await insertSigner({
      orgId: orgA,
      envelopeId: e2.envelopeId,
      name: 'Hoang Van Minh',
      email: 'minh@thietbi.example',
      roleKey: 'mua_hang',
      roleLabel: 'Ben mua',
      signedAt: completedOlder,
    });
    await insertField({
      orgId: orgA,
      envelopeId: e2.envelopeId,
      signerId: s2,
      fieldType: 'formula',
      fieldKey: 'tam_tinh',
      label: 'Tam tinh',
      yNorm: '0.200000',
      formulaJson: { expression: '5 * 1250000', decimals: 0, currency: 'VND' },
      valueText: '6250000',
      filledAt: completedOlder,
    });
    await insertField({
      orgId: orgA,
      envelopeId: e2.envelopeId,
      signerId: s2,
      fieldType: 'formula',
      fieldKey: 'tong_thanh_toan',
      label: 'Tong thanh toan',
      yNorm: '0.300000',
      formulaJson: { expression: 'tam_tinh + VAT(tam_tinh, 8)', decimals: 0, currency: 'VND' },
      valueText: '6750000',
      filledAt: completedOlder,
    });

    // 3. In-progress envelope in orgA (must be excluded because status != 'completed')
    const eDraft = await createEnvelope(ownerA, orgA, '07/2026/HĐDV - Dang cho ky');
    await adminReplica(
      `UPDATE ludy_sign.envelope SET status = 'in_progress' WHERE org_id = $1 AND id = $2`,
      [orgA, eDraft.envelopeId],
    );

    // 4. Confidential hr_contract created by ownerA -> visible to ownerA, HIDDEN from memberA
    const hrEnv = await createEnvelope(ownerA, orgA, 'HD Lao dong Giam doc Kinh doanh', 'hr_contract');
    await adminReplica(
      `UPDATE ludy_sign.envelope
       SET status = 'completed',
           sent_at = '2026-11-18T01:00:00.000Z',
           completed_at = '2026-11-18T05:00:00.000Z'
       WHERE org_id = $1 AND id = $2`,
      [orgA, hrEnv.envelopeId],
    );
    const sHr = await insertSigner({
      orgId: orgA,
      envelopeId: hrEnv.envelopeId,
      name: 'Nhan su Cap cao',
      email: 'exec@company.example',
      signedAt: '2026-11-18T05:00:00.000Z',
    });
    await insertField({
      orgId: orgA,
      envelopeId: hrEnv.envelopeId,
      signerId: sHr,
      fieldType: 'number',
      fieldKey: 'luong_co_ban',
      label: 'Luong co ban',
      valueText: '65000000',
      filledAt: '2026-11-18T05:00:00.000Z',
    });

    // 5. Confidential completed meeting_minutes retained ONLY for ownerA -> HIDDEN from memberA
    const minutesEnv = await createEnvelope(ownerA, orgA, 'Bien ban Hop HDQT Quy 4');
    await adminReplica(
      `UPDATE ludy_sign.envelope
       SET source_kind = 'meeting_minutes',
           source_id = $3,
           source_revision = 'legacy',
           status = 'completed',
           sent_at = '2026-11-17T01:00:00.000Z',
           completed_at = '2026-11-17T04:00:00.000Z',
           retained_org_visible = false,
           retained_reader_ids = ARRAY[$4::uuid]
       WHERE org_id = $1 AND id = $2`,
      [orgA, minutesEnv.envelopeId, randomUUID(), ownerA],
    );
    const sMin = await insertSigner({
      orgId: orgA,
      envelopeId: minutesEnv.envelopeId,
      name: 'Chu toa HDQT',
      email: 'chair@company.example',
      signedAt: '2026-11-17T04:00:00.000Z',
    });
    await insertField({
      orgId: orgA,
      envelopeId: minutesEnv.envelopeId,
      signerId: sMin,
      fieldType: 'text',
      fieldKey: 'nghi_quyet_mat',
      label: 'Nghi quyet mat',
      valueText: 'Phuong an M&A noi bo',
      filledAt: '2026-11-17T04:00:00.000Z',
    });

    // --- Query as memberA: sees ONLY e1 and e2 (neither hr_contract nor meeting_minutes!) ---
    const memberRes = await runtime.query<SignEnvelopeFieldResponsesResult>(
      'sign.envelope.field_responses',
      {},
      { actor: asUser(memberA), orgId: orgA },
    );

    expect(JSON.stringify(memberRes)).not.toContain(secretPngMarker);
    expect(JSON.stringify(memberRes)).not.toContain('65000000');
    expect(JSON.stringify(memberRes)).not.toContain('Phuong an M&A noi bo');
    expect(memberRes.totalMatched).toBe(2);
    expect(memberRes.truncated).toBe(false);
    expect(memberRes.hasConfidentialRows).toBe(false);
    expect(memberRes.rows.map((r) => r.envelopeId)).toEqual([e1.envelopeId, e2.envelopeId]);

    const row1 = memberRes.rows[0]!;
    expect(row1.contractNumber).toBe('05/2026/HĐDV-ABC');
    expect(row1.templateId).toBe(tplSalesId);
    expect(row1.templateTitle).toBe('Mau Hop Dong Dich Vu');
    expect(row1.folderId).toBe(folderCreated.folderId);
    expect(row1.folderName).toBe('Khach hang Q4');
    expect(row1.signerName).toBe('Pham Thi Lan');
    expect(row1.signerEmail).toBe('lan@saomai.example');
    expect(row1.signerRole).toBe('Dai dien Ben B');
    expect(row1.signers).toHaveLength(1);
    expect(row1.totalDecimal).toBe('20900000');
    expect(row1.totalCurrency).toBe('VND');
    expect(row1.cells['key:ten_doanh_nghiep']?.displayValue).toBe('Cong ty TNHH Sao Mai');
    expect(row1.cells['key:so_thang']?.decimalValue).toBe('12');
    expect(row1.cells['key:chu_ky_tt']?.displayValue).toBe('Theo quy');
    expect(row1.cells['key:hinh_thuc_hd']?.displayValue).toBe('Hoa don VAT');
    expect(row1.cells['key:dong_y_dieu_khoan']?.checkedValue).toBe(true);
    expect(row1.cells['key:ngay_hieu_luc']?.displayValue).toBe('2026-12-01');
    expect(row1.cells['key:bang_gia_goi']).toMatchObject({
      fieldType: 'pricing_table',
      decimalValue: '20900000',
      packageName: 'Goi Chuyen Nghiep',
      filled: true,
    });
    expect(row1.cells['key:ghi_chu_ an']?.conditionallyHidden).toBe(true);

    // Sink formula total on e2 avoids double counting tam_tinh + tong_thanh_toan
    const row2 = memberRes.rows[1]!;
    expect(row2.contractNumber).toBe('06/2026/HĐMB');
    expect(row2.totalDecimal).toBe('6750000');
    expect(row2.totalCurrency).toBe('VND');

    // Explicit envelopeIds probe by memberA against confidential IDs returns 0 rows (no oracle leak)
    const memberProbeConfidential = await runtime.query<SignEnvelopeFieldResponsesResult>(
      'sign.envelope.field_responses',
      { envelopeIds: [hrEnv.envelopeId, minutesEnv.envelopeId] },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(memberProbeConfidential.rows).toEqual([]);
    expect(memberProbeConfidential.totalMatched).toBe(0);

    // --- Query as ownerA: sees all 4 completed envelopes and sets hasConfidentialRows = true ---
    const ownerRes = await runtime.query<SignEnvelopeFieldResponsesResult>(
      'sign.envelope.field_responses',
      {},
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(ownerRes.totalMatched).toBe(4);
    expect(ownerRes.hasConfidentialRows).toBe(true);
    expect(ownerRes.rows.map((r) => r.envelopeId)).toEqual([
      e1.envelopeId,
      hrEnv.envelopeId,
      minutesEnv.envelopeId,
      e2.envelopeId,
    ]);

    // Filter by templateId -> returns e1 only (hasConfidentialRows = false)
    const byTemplate = await runtime.query<SignEnvelopeFieldResponsesResult>(
      'sign.envelope.field_responses',
      { templateId: tplSalesId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(byTemplate.rows.map((r) => r.envelopeId)).toEqual([e1.envelopeId]);
    expect(byTemplate.hasConfidentialRows).toBe(false);

    // Filter by folderId -> returns e1 only
    const byFolder = await runtime.query<SignEnvelopeFieldResponsesResult>(
      'sign.envelope.field_responses',
      { folderId: folderCreated.folderId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(byFolder.rows.map((r) => r.envelopeId)).toEqual([e1.envelopeId]);

    // Filter by date window -> October 2026 returns e2 only
    const byDateWindow = await runtime.query<SignEnvelopeFieldResponsesResult>(
      'sign.envelope.field_responses',
      { dateFrom: '2026-10-01', dateTo: '2026-10-31' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(byDateWindow.rows.map((r) => r.envelopeId)).toEqual([e2.envelopeId]);

    // Bounded limit sets envelopesTruncated = true and truncated = true
    const limited = await runtime.query<SignEnvelopeFieldResponsesResult>(
      'sign.envelope.field_responses',
      { limit: 1 },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(limited.rows).toHaveLength(1);
    expect(limited.totalMatched).toBe(2);
    expect(limited.envelopesTruncated).toBe(true);
    expect(limited.truncated).toBe(true);

    // --- Cross-org RLS isolation: ownerB in orgB sees 0 rows even if passing orgA envelopeIds ---
    const orgBRes = await runtime.query<SignEnvelopeFieldResponsesResult>(
      'sign.envelope.field_responses',
      { envelopeIds: [e1.envelopeId, e2.envelopeId] },
      { actor: asUser(ownerB), orgId: orgB },
    );
    expect(orgBRes.rows).toEqual([]);
    expect(orgBRes.totalMatched).toBe(0);
    expect(orgBRes.columns).toEqual([]);

    // --- Column cap: > 50 distinct columns sets columnsTruncated = true and caps columns at 50 ---
    const eManyCols = await createEnvelope(ownerA, orgA, '09/2026/HĐDV - Hop dong 55 truong');
    await adminReplica(
      `UPDATE ludy_sign.envelope
       SET status = 'completed',
           sent_at = '2026-11-21T01:00:00.000Z',
           completed_at = '2026-11-21T02:00:00.000Z'
       WHERE org_id = $1 AND id = $2`,
      [orgA, eManyCols.envelopeId],
    );
    const sMany = await insertSigner({
      orgId: orgA,
      envelopeId: eManyCols.envelopeId,
      name: 'Khach 55 Truong',
      email: 'many@example.com',
      signedAt: '2026-11-21T02:00:00.000Z',
    });
    for (let i = 1; i <= 55; i += 1) {
      await insertField({
        orgId: orgA,
        envelopeId: eManyCols.envelopeId,
        signerId: sMany,
        fieldType: 'text',
        fieldKey: `custom_col_${String(i).padStart(2, '0')}`,
        label: `Truong ${i}`,
        valueText: `Gia tri ${i}`,
        filledAt: '2026-11-21T02:00:00.000Z',
      });
    }
    const cappedColsRes = await runtime.query<SignEnvelopeFieldResponsesResult>(
      'sign.envelope.field_responses',
      { envelopeIds: [eManyCols.envelopeId] },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(cappedColsRes.columns).toHaveLength(50);
    expect(cappedColsRes.columnsTruncated).toBe(true);
    expect(cappedColsRes.truncated).toBe(true);
  });
});
