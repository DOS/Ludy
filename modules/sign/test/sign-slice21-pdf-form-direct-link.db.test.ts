// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration & security tests for eSign Slice 21 (#7736):
//   - public_direct_resolve projects formFields for single-PDF templates (excluding signature/formula/pricing_table)
//   - public_direct_resolve withholds formFields before OTP verification (oracle protection) and public_direct_start gates OTP before field checks
//   - public_direct_start (9-arg) strictly validates p_field_values (unknown key, required field, dropdown/radio options, numeric format, control chars, >2000 chars)
//   - public_direct_start pre-populates ludy_sign.field value_text / value_checked while keeping filled_at = NULL
//   - public_record_view projects both valueText and valueChecked for Step 2 pre-fill
//   - 7-arg and 8-arg public_direct_start overloads remain backwards compatible
//   - sign.template.ai_source returns template metadata for writers
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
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
  generateRawSigningToken,
  hashSigningToken,
  signAiQueries,
  signCommands,
  signManifest,
  signQueries,
} from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('eSign Slice 21 PDF Form-First Direct Link on PostgreSQL 17 (#7736)', () => {
  const dbName = `ludy_test_sign_s21_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgId = '';
  let ownerId = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asSystem = (component: string) => ({ type: 'system' as const, component });

  async function ingestPdf(label: string): Promise<string> {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-s21-${label}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
    );
    const sha256 = sha256Hex(bytes);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${label}.pdf`,
        contentType: 'application/pdf',
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey: fileKey(orgId, sha256),
        generation: contentGeneration(sha256),
        source: 'sign_document',
      },
      { actor: asUser(ownerId), orgId },
    );
    return fileId;
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1 });
    try {
      await rootPool.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await rootPool.end();
    }

    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 's21-app-pw', ludy_worker: 's21-worker-pw' });

    const loginUrl = (user: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = pw;
      return u.toString();
    };

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: loginUrl('ludy_app', 's21-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: loginUrl('ludy_worker', 's21-worker-pw'), max: 3 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: [...signQueries, ...signAiQueries] });

    workerRuntime = new Runtime(workerDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: [...signQueries, ...signAiQueries] });

    ownerId = await upsertIdentity(appDb, {
      issuer: 'https://auth.example.com',
      subject: `owner-s21-${randomUUID()}`,
      email: 'owner.s21@example.com',
      name: 'Owner S21',
    });

    orgId = (await createOrg(runtime, asUser(ownerId), 'Cong ty S21')).orgId;

    await runtime.execute(
      'kernel.org.set_app',
      { module: 'sign', enabled: true },
      { actor: asUser(ownerId), orgId },
    );
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1 });
    try {
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await rootPool.end();
    }
  });

  it('projects formFields (excluding signature/formula/pricing_table), validates fieldValues strictly, and pre-populates Step 2 fields with filled_at = NULL', async () => {
    const fileId = await ingestPdf(`slice21-form-${randomUUID()}`);
    const created = await runtime.execute<{ templateId: string }>(
      'sign.template.create',
      { title: 'Phieu dang ky PDF S21', sourceFileId: fileId },
      { actor: asUser(ownerId), orgId },
    );
    const templateId = created.templateId;

    await workerRuntime.execute(
      'sign.template.inspect_complete',
      {
        templateId,
        outcome: 'passed',
        pageCount: 2,
        pageDimensions: [
          { page: 1, widthPt: 595, heightPt: 842, rotation: 0 },
          { page: 2, widthPt: 595, heightPt: 842, rotation: 0 },
        ],
      },
      { actor: asSystem('sign-worker'), orgId },
    );

    await runtime.execute(
      'sign.template.roles_set',
      {
        templateId,
        roles: [
          {
            roleKey: 'r1',
            signerRole: 'signer',
            roleLabel: 'Khach hang',
            routingOrder: 1,
            deliveryMode: 'link',
            requireEmailOtp: false,
          },
        ],
      },
      { actor: asUser(ownerId), orgId },
    );

    await runtime.execute(
      'sign.template.fields_set',
      {
        templateId,
        fields: [
          {
            roleKey: 'r1',
            fieldKey: 'phone',
            fieldType: 'text',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.2,
            wNorm: 0.35,
            hNorm: 0.045,
            label: 'So dien thoai',
            required: true,
          },
          {
            roleKey: 'r1',
            fieldKey: 'qty',
            fieldType: 'number',
            pageNumber: 1,
            xNorm: 0.5,
            yNorm: 0.2,
            wNorm: 0.2,
            hNorm: 0.045,
            label: 'So luong',
            required: true,
          },
          {
            roleKey: 'r1',
            fieldKey: 'plan',
            fieldType: 'dropdown',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.3,
            wNorm: 0.35,
            hNorm: 0.045,
            label: 'Goi dich vu',
            required: true,
            options: ['Co ban', 'Nang cao'],
          },
          {
            roleKey: 'r1',
            fieldKey: 'agree_terms',
            fieldType: 'checkbox',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.4,
            wNorm: 0.05,
            hNorm: 0.04,
            label: 'Dong y dieu khoan',
            required: true,
          },
          {
            roleKey: 'r1',
            fieldKey: 'calc_total',
            fieldType: 'formula',
            pageNumber: 1,
            xNorm: 0.5,
            yNorm: 0.3,
            wNorm: 0.25,
            hNorm: 0.045,
            label: 'Tong tinh toan',
            required: false,
            formula: { expression: 'qty * 1000', decimals: 0 },
          },
          {
            roleKey: 'r1',
            fieldKey: 'pricing_1',
            fieldType: 'pricing_table',
            pageNumber: 2,
            xNorm: 0.1,
            yNorm: 0.2,
            wNorm: 0.8,
            hNorm: 0.25,
            label: 'Bang gia',
            required: false,
            options: {
              currency: 'VND',
              vatRate: '8',
              packages: [{ id: 'pkg_basic', name: 'Co ban', unitPrice: '1000000' }],
            },
          },
          {
            roleKey: 'r1',
            fieldKey: 'sig_1',
            fieldType: 'signature',
            pageNumber: 2,
            xNorm: 0.55,
            yNorm: 0.75,
            wNorm: 0.3,
            hNorm: 0.1,
            label: 'Chu ky',
            required: true,
          },
        ],
      },
      { actor: asUser(ownerId), orgId },
    );

    const detail = await runtime.query<{
      fields: Array<{ id: string; fieldKey: string | null; fieldType: string }>;
    }>(
      'sign.template.get',
      { templateId },
      { actor: asUser(ownerId), orgId },
    );

    const byKey = new Map(detail.fields.map((f) => [f.fieldKey, f.id]));
    const phoneId = byKey.get('phone')!;
    const qtyId = byKey.get('qty')!;
    const planId = byKey.get('plan')!;
    const agreeId = byKey.get('agree_terms')!;
    const formulaId = byKey.get('calc_total')!;
    const pricingId = byKey.get('pricing_1')!;
    const sigId = byKey.get('sig_1')!;

    await runtime.execute(
      'sign.template.update',
      { templateId, status: 'active' },
      { actor: asUser(ownerId), orgId },
    );

    const dl = await runtime.execute<{ token: string | null }>(
      'sign.template.direct_link_set',
      { templateId, enabled: true, requireEmailOtp: false },
      { actor: asUser(ownerId), orgId },
    );
    const tokenHash = hashSigningToken(dl.token!);

    // 1. public_direct_resolve projects ONLY the 4 fillable non-signature fields (excluding signature, formula, pricing_table)
    const resolved = await runtime.orgless(async (db) => {
      const { rows } = await sql<{
        resolved: { state: string; formFields?: Array<{ id: string; fieldType: string; options: string[] | null }> };
      }>`
        SELECT ludy_sign.public_direct_resolve(${tokenHash}, NULL) AS resolved
      `.execute(db);
      return rows[0]?.resolved;
    });
    expect(resolved?.state).toBe('ready');
    expect(resolved?.formFields?.map((f) => f.id)).toEqual([phoneId, qtyId, planId, agreeId]);
    expect(resolved?.formFields?.some((f) => f.id === sigId || f.id === formulaId || f.id === pricingId)).toBe(false);
    expect(resolved?.formFields?.find((f) => f.id === planId)?.options).toEqual(['Co ban', 'Nang cao']);

    // 2. Rejects unknown / signature field ID
    const badKey = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ res: { status: string; code?: string } }>`
        SELECT ludy_sign.public_direct_start(
          ${tokenHash}, 'Khach A', 'khach.a@example.com', NULL, ${hashSigningToken(generateRawSigningToken())},
          NULL::jsonb, NULL, 'test-ua',
          ${JSON.stringify({ [sigId]: { valueText: 'forged' } })}::jsonb
        ) AS res
      `.execute(db);
      return rows[0]?.res;
    });
    expect(badKey?.status).toBe('error');
    expect(badKey?.code).toBe('SIGN_INVALID_FIELD_VALUE');

    // 3. Rejects invalid dropdown option
    const badOpt = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ res: { status: string; code?: string } }>`
        SELECT ludy_sign.public_direct_start(
          ${tokenHash}, 'Khach A', 'khach.a@example.com', NULL, ${hashSigningToken(generateRawSigningToken())},
          NULL::jsonb, NULL, 'test-ua',
          ${JSON.stringify({
            [phoneId]: { valueText: '0900000001' },
            [qtyId]: { valueText: '2' },
            [planId]: { valueText: 'Goi khong ton tai' },
            [agreeId]: { valueChecked: true },
          })}::jsonb
        ) AS res
      `.execute(db);
      return rows[0]?.res;
    });
    expect(badOpt?.status).toBe('error');
    expect(badOpt?.code).toBe('SIGN_INVALID_FIELD_VALUE');

    // 4. Rejects invalid number format
    const badNum = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ res: { status: string; code?: string } }>`
        SELECT ludy_sign.public_direct_start(
          ${tokenHash}, 'Khach A', 'khach.a@example.com', NULL, ${hashSigningToken(generateRawSigningToken())},
          NULL::jsonb, NULL, 'test-ua',
          ${JSON.stringify({
            [phoneId]: { valueText: '0900000001' },
            [qtyId]: { valueText: '-10' },
            [planId]: { valueText: 'Co ban' },
            [agreeId]: { valueChecked: true },
          })}::jsonb
        ) AS res
      `.execute(db);
      return rows[0]?.res;
    });
    expect(badNum?.status).toBe('error');
    expect(badNum?.code).toBe('SIGN_INVALID_FIELD_VALUE');

    // 5. Rejects control characters and >2000-char text
    const badCtrl = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ res: { status: string; code?: string } }>`
        SELECT ludy_sign.public_direct_start(
          ${tokenHash}, 'Khach A', 'khach.a@example.com', NULL, ${hashSigningToken(generateRawSigningToken())},
          NULL::jsonb, NULL, 'test-ua',
          ${JSON.stringify({
            [phoneId]: { valueText: '0900000001\nINJECT' },
            [qtyId]: { valueText: '2' },
            [planId]: { valueText: 'Co ban' },
            [agreeId]: { valueChecked: true },
          })}::jsonb
        ) AS res
      `.execute(db);
      return rows[0]?.res;
    });
    expect(badCtrl?.status).toBe('error');
    expect(badCtrl?.code).toBe('SIGN_INVALID_FIELD_VALUE');

    const badLen = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ res: { status: string; code?: string } }>`
        SELECT ludy_sign.public_direct_start(
          ${tokenHash}, 'Khach A', 'khach.a@example.com', NULL, ${hashSigningToken(generateRawSigningToken())},
          NULL::jsonb, NULL, 'test-ua',
          ${JSON.stringify({
            [phoneId]: { valueText: 'a'.repeat(2001) },
            [qtyId]: { valueText: '2' },
            [planId]: { valueText: 'Co ban' },
            [agreeId]: { valueChecked: true },
          })}::jsonb
        ) AS res
      `.execute(db);
      return rows[0]?.res;
    });
    expect(badLen?.status).toBe('error');
    expect(badLen?.code).toBe('SIGN_INVALID_FIELD_VALUE');

    // 6. Rejects missing required field
    const missingReq = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ res: { status: string; code?: string } }>`
        SELECT ludy_sign.public_direct_start(
          ${tokenHash}, 'Khach A', 'khach.a@example.com', NULL, ${hashSigningToken(generateRawSigningToken())},
          NULL::jsonb, NULL, 'test-ua',
          ${JSON.stringify({
            [phoneId]: { valueText: '0900000001' },
            [qtyId]: { valueText: '3' },
            [planId]: { valueText: 'Co ban' },
          })}::jsonb
        ) AS res
      `.execute(db);
      return rows[0]?.res;
    });
    expect(missingReq?.status).toBe('error');
    expect(missingReq?.code).toBe('SIGN_INVALID_FIELD_VALUE');

    // 7. Valid 9-arg submission pre-populates Step 2 ludy_sign.field rows with filled_at = NULL
    const rawStep2Token = generateRawSigningToken();
    const step2TokenHash = hashSigningToken(rawStep2Token);
    const started = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ res: { status: string; envelopeId?: string } }>`
        SELECT ludy_sign.public_direct_start(
          ${tokenHash}, 'Nguyen Van A', 'nguyenvana@example.com', NULL, ${step2TokenHash},
          NULL::jsonb, NULL, 'test-ua',
          ${JSON.stringify({
            [phoneId]: { valueText: '0900000001' },
            [qtyId]: { valueText: '5' },
            [planId]: { valueText: 'Nang cao' },
            [agreeId]: { valueChecked: true },
          })}::jsonb
        ) AS res
      `.execute(db);
      return rows[0]?.res;
    });
    expect(started?.status).toBe('ok');
    expect(started?.envelopeId).toBeTruthy();

    const dbFields = await adminPool!.query<{
      field_key: string;
      value_text: string | null;
      value_checked: boolean | null;
      filled_at: string | null;
    }>(
      `SELECT field_key, value_text, value_checked, filled_at
       FROM ludy_sign.field
       WHERE envelope_id = $1
       ORDER BY field_key`,
      [started!.envelopeId],
    );
    const mapDb = new Map(dbFields.rows.map((r) => [r.field_key, r]));
    expect(mapDb.get('phone')?.value_text).toBe('0900000001');
    expect(mapDb.get('phone')?.filled_at).toBeNull();
    expect(mapDb.get('qty')?.value_text).toBe('5');
    expect(mapDb.get('plan')?.value_text).toBe('Nang cao');
    expect(mapDb.get('agree_terms')?.value_checked).toBe(true);
    expect(mapDb.get('agree_terms')?.filled_at).toBeNull();
    expect(mapDb.get('sig_1')?.value_text).toBeNull();

    // Verify public_record_view projects both valueText and valueChecked for Step 2
    const step2View = await runtime.orgless(async (db) => {
      const { rows } = await sql<{
        view: {
          state: string;
          fields: Array<{ fieldKey: string; valueText: string | null; valueChecked: boolean | null }>;
        };
      }>`
        SELECT ludy_sign.public_record_view(${step2TokenHash}, NULL, 'test-ua') AS view
      `.execute(db);
      return rows[0]?.view;
    });
    expect(step2View?.state).toBe('ready');
    const step2ByKey = new Map(step2View!.fields.map((f) => [f.fieldKey, f]));
    expect(step2ByKey.get('phone')?.valueText).toBe('0900000001');
    expect(step2ByKey.get('plan')?.valueText).toBe('Nang cao');
    expect(step2ByKey.get('agree_terms')?.valueChecked).toBe(true);

    // 8. Backwards compatibility: 7-arg and 8-arg public_direct_start overloads still work cleanly
    const started7 = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ res: { status: string; envelopeId?: string } }>`
        SELECT ludy_sign.public_direct_start(
          ${tokenHash}, 'Legacy Seven', 'legacy7@example.com', NULL, ${hashSigningToken(generateRawSigningToken())},
          NULL, 'test-ua'
        ) AS res
      `.execute(db);
      return rows[0]?.res;
    });
    expect(started7?.status).toBe('ok');

    const started8 = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ res: { status: string; envelopeId?: string } }>`
        SELECT ludy_sign.public_direct_start(
          ${tokenHash}, 'Legacy Eight', 'legacy8@example.com', NULL, ${hashSigningToken(generateRawSigningToken())},
          NULL::jsonb, NULL, 'test-ua'
        ) AS res
      `.execute(db);
      return rows[0]?.res;
    });
    expect(started8?.status).toBe('ok');
  });

  it('withholds formFields before OTP verification and blocks p_field_values probing prior to OTP', async () => {
    const fileId = await ingestPdf(`slice21-otp-${randomUUID()}`);
    const created = await runtime.execute<{ templateId: string }>(
      'sign.template.create',
      { title: 'Phieu OTP S21', sourceFileId: fileId },
      { actor: asUser(ownerId), orgId },
    );
    const templateId = created.templateId;

    await workerRuntime.execute(
      'sign.template.inspect_complete',
      {
        templateId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
      },
      { actor: asSystem('sign-worker'), orgId },
    );

    await runtime.execute(
      'sign.template.roles_set',
      {
        templateId,
        roles: [
          {
            roleKey: 'r1',
            signerRole: 'signer',
            roleLabel: 'Khach hang OTP',
            routingOrder: 1,
            deliveryMode: 'email',
            requireEmailOtp: true,
          },
        ],
      },
      { actor: asUser(ownerId), orgId },
    );

    await runtime.execute(
      'sign.template.fields_set',
      {
        templateId,
        fields: [
          {
            roleKey: 'r1',
            fieldKey: 'secret_note',
            fieldType: 'text',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.2,
            wNorm: 0.4,
            hNorm: 0.045,
            label: 'Ghi chu rieng',
            required: true,
          },
          {
            roleKey: 'r1',
            fieldKey: 'sig_otp',
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.55,
            yNorm: 0.75,
            wNorm: 0.3,
            hNorm: 0.1,
            label: 'Chu ky',
            required: true,
          },
        ],
      },
      { actor: asUser(ownerId), orgId },
    );

    await runtime.execute(
      'sign.template.update',
      { templateId, status: 'active' },
      { actor: asUser(ownerId), orgId },
    );

    const dl = await runtime.execute<{ token: string | null }>(
      'sign.template.direct_link_set',
      { templateId, enabled: true, requireEmailOtp: true },
      { actor: asUser(ownerId), orgId },
    );
    const tokenHash = hashSigningToken(dl.token!);

    // Pre-OTP resolve must omit formFields completely
    const preOtpView = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ resolved: Record<string, unknown> }>`
        SELECT ludy_sign.public_direct_resolve(${tokenHash}, NULL) AS resolved
      `.execute(db);
      return rows[0]?.resolved;
    });
    expect(preOtpView?.state).toBe('otp_required');
    expect('formFields' in (preOtpView ?? {})).toBe(false);

    // Pre-OTP start with invalid p_field_values must return SIGN_OTP_REQUIRED (403), NOT SIGN_INVALID_FIELD_VALUE
    const preOtpProbe = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ res: { status: string; code?: string; httpStatus?: number } }>`
        SELECT ludy_sign.public_direct_start(
          ${tokenHash}, 'Probe User', 'probe@example.com', NULL, ${hashSigningToken(generateRawSigningToken())},
          NULL::jsonb, NULL, 'test-ua',
          ${JSON.stringify({ [randomUUID()]: { valueText: 'probe' } })}::jsonb
        ) AS res
      `.execute(db);
      return rows[0]?.res;
    });
    expect(preOtpProbe?.status).toBe('error');
    expect(preOtpProbe?.code).toBe('SIGN_OTP_REQUIRED');
    expect(preOtpProbe?.httpStatus).toBe(403);
  });

  it('keeps sign.template.ai_source accessible to writers and returns template layout metadata', async () => {
    const fileId = await ingestPdf(`slice21-ai-source-${randomUUID()}`);
    const created = await runtime.execute<{ templateId: string }>(
      'sign.template.create',
      { title: 'Mau PDF AI Source', sourceFileId: fileId },
      { actor: asUser(ownerId), orgId },
    );
    const source = await runtime.query<{ templateId: string; title: string; pageCount: number; aiStopped: boolean }>(
      'sign.template.ai_source',
      { templateId: created.templateId },
      { actor: asUser(ownerId), orgId },
    );
    expect(source.templateId).toBe(created.templateId);
    expect(source.title).toBe('Mau PDF AI Source');
    expect(source.pageCount).toBeGreaterThanOrEqual(1);
    expect(typeof source.aiStopped).toBe('boolean');
  });
});
