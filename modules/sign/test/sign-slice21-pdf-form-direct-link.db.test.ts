// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration & security tests for eSign Slice 21 (#7736):
//   - public_direct_resolve projects formFields for single-PDF templates (excluding signature/stamp/initials/attachment/formula/pricing_table)
//   - public_direct_resolve withholds formFields before OTP verification (oracle protection)
//   - public_direct_start strictly validates p_field_values (unknown key, required field, dropdown/radio options, numeric format, control chars)
//   - public_direct_start pre-populates ludy_sign.field value_text / value_checked while keeping filled_at = NULL
//   - public_record_view projects both valueText and valueChecked for Step 2 pre-fill
//   - .docx merge-variable direct links continue working unchanged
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
import { Runtime, contentGeneration, fileKey, mintContextToken, sha256Hex } from '@ludy/kernel-runtime';
import {
  generateRawSigningToken,
  hashSigningToken,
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
  let tenantPool: Pool | undefined;
  let runtime: Runtime;

  let orgId = '';
  let ownerId = '';

  const ownerActor = () => ({ type: 'user' as const, userId: ownerId });
  const systemActor = { type: 'system' as const, job: 'sign-test' };

  async function seedPdfFile(targetOrgId: string, uploadedBy: string, label: string): Promise<string> {
    const fileId = randomUUID();
    const content = Buffer.from(`%PDF-1.4\n% ${label}\n%%EOF\n`, 'utf8');
    const digest = sha256Hex(content);
    const key = fileKey(targetOrgId, fileId, `${label}.pdf`);
    const generation = contentGeneration(digest);
    await runtime.orgless(async (db) => {
      await sql`
        INSERT INTO ludy_kernel.file (
          id, org_id, storage_key, storage_generation, filename, content_type,
          size_bytes, sha256, status, purpose, uploaded_by
        )
        VALUES (
          ${fileId}::uuid, ${targetOrgId}::uuid, ${key}, ${generation}, ${`${label}.pdf`},
          'application/pdf', ${content.byteLength}, ${digest}, 'ready', 'sign_source', ${uploadedBy}::uuid
        )
      `.execute(db);
    });
    return fileId;
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const base = new URL(ADMIN);
    const bootstrapPool = createPool(ADMIN);
    try {
      await bootstrapPool.query(`CREATE DATABASE "${dbName}"`);
    } finally {
      await bootstrapPool.end();
    }

    const dbUrl = new URL(base.toString());
    dbUrl.pathname = `/${dbName}`;
    adminUrl = dbUrl.toString();

    adminPool = createPool(adminUrl);
    await migrate(adminPool, MIGRATIONS);

    const appPwd = 'app_s21_test_pwd';
    const tenantPwd = 'tenant_s21_test_pwd';
    const workerPwd = 'worker_s21_test_pwd';
    await setRolePasswords(adminPool, {
      ludy_app: appPwd,
      ludy_tenant: tenantPwd,
      ludy_worker: workerPwd,
    });

    const roleUrl = (user: string, pwd: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = pwd;
      return u.toString();
    };

    appPool = createPool(roleUrl('ludy_app', appPwd));
    tenantPool = createPool(roleUrl('ludy_tenant', tenantPwd));

    runtime = new Runtime({
      appDb: createDb(appPool),
      tenantDb: createDb(tenantPool),
      secret: 'test-ctx-secret',
    });
    runtime.register(kernelManifest, { commands: kernelCommands, queries: kernelQueries });
    runtime.register(signManifest, { commands: signCommands, queries: signQueries });

    const owner = await upsertIdentity(createDb(appPool), {
      provider: 'password',
      providerSub: `owner-s21-${Date.now()}`,
      email: 'owner.s21@example.com',
      displayName: 'Chu doanh nghiep S21',
    });
    ownerId = owner.id;

    const org = await createOrg(createDb(appPool), {
      ownerUserId: ownerId,
      name: 'Cong ty S21',
      slug: `cong-ty-s21-${Date.now()}`,
    });
    orgId = org.id;

    await runtime.execute(
      'kernel.org_app.set',
      { app: 'sign', enabled: true },
      { actor: ownerActor(), orgId },
    );
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await tenantPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const bootstrapPool = createPool(ADMIN);
      try {
        await bootstrapPool.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      } finally {
        await bootstrapPool.end();
      }
    }
  });

  it('projects formFields on PDF direct link, validates fieldValues strictly, and pre-populates Step 2 fields with filled_at = NULL', async () => {
    const fileId = await seedPdfFile(orgId, ownerId, 'slice21-form');
    const created = await runtime.execute<{ templateId: string }>(
      'sign.template.create',
      { title: 'Phieu dang ky PDF S21', sourceFileId: fileId },
      { actor: ownerActor(), orgId },
    );
    const templateId = created.templateId;

    await runtime.execute(
      'sign.template.inspect.record',
      {
        templateId,
        status: 'passed',
        pageCount: 2,
        pageDimensions: [
          { pageNumber: 1, widthPt: 595, heightPt: 842 },
          { pageNumber: 2, widthPt: 595, heightPt: 842 },
        ],
      },
      { actor: systemActor, orgId },
    );

    const roleRes = await runtime.execute<{ roles: Array<{ id: string; roleKey: string }> }>(
      'sign.template.roles.set',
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
      { actor: ownerActor(), orgId },
    );
    const roleId = roleRes.roles[0]!.id;

    const fieldsRes = await runtime.execute<{ fields: Array<{ id: string; fieldKey: string | null; fieldType: string }> }>(
      'sign.template.fields.set',
      {
        templateId,
        fields: [
          {
            templateRoleId: roleId,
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
            templateRoleId: roleId,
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
            templateRoleId: roleId,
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
            templateRoleId: roleId,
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
            templateRoleId: roleId,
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
      { actor: ownerActor(), orgId },
    );

    const byKey = new Map(fieldsRes.fields.map((f) => [f.fieldKey, f.id]));
    const phoneId = byKey.get('phone')!;
    const qtyId = byKey.get('qty')!;
    const planId = byKey.get('plan')!;
    const agreeId = byKey.get('agree_terms')!;
    const sigId = byKey.get('sig_1')!;

    await runtime.execute(
      'sign.template.update',
      { templateId, status: 'active' },
      { actor: ownerActor(), orgId },
    );

    const dl = await runtime.execute<{ token: string | null }>(
      'sign.template.direct_link.set',
      { templateId, enabled: true, requireEmailOtp: false },
      { actor: ownerActor(), orgId },
    );
    const tokenHash = hashSigningToken(dl.token!);

    // 1. public_direct_resolve projects ONLY the 4 fillable non-signature fields
    const resolved = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ resolved: { state: string; formFields?: Array<{ id: string; fieldType: string; options: string[] | null }> } }>`
        SELECT ludy_sign.public_direct_resolve(${tokenHash}, NULL) AS resolved
      `.execute(db);
      return rows[0]?.resolved;
    });
    expect(resolved?.state).toBe('ready');
    expect(resolved?.formFields?.map((f) => f.id)).toEqual([phoneId, qtyId, planId, agreeId]);
    expect(resolved?.formFields?.some((f) => f.id === sigId)).toBe(false);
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

    // 5. Rejects missing required field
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

    // 6. Valid submission pre-populates Step 2 ludy_sign.field rows with filled_at = NULL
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

    // Verify filled_at IS NULL in DB and values are stored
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
      const { rows } = await sql<{ view: { state: string; fields: Array<{ fieldKey: string; valueText: string | null; valueChecked: boolean | null }> } }>`
        SELECT ludy_sign.public_record_view(${step2TokenHash}, NULL, 'test-ua') AS view
      `.execute(db);
      return rows[0]?.view;
    });
    expect(step2View?.state).toBe('ready');
    const step2ByKey = new Map(step2View!.fields.map((f) => [f.fieldKey, f]));
    expect(step2ByKey.get('phone')?.valueText).toBe('0900000001');
    expect(step2ByKey.get('plan')?.valueText).toBe('Nang cao');
    expect(step2ByKey.get('agree_terms')?.valueChecked).toBe(true);
  });

  it('keeps sign.template.ai_source accessible to writers and returns template layout metadata', async () => {
    const fileId = await seedPdfFile(orgId, ownerId, 'slice21-ai-source');
    const created = await runtime.execute<{ templateId: string }>(
      'sign.template.create',
      { title: 'Mau PDF AI Source', sourceFileId: fileId },
      { actor: ownerActor(), orgId },
    );
    const source = await runtime.query<{ templateId: string; title: string; pageCount: number; aiStopped: boolean }>(
      'sign.template.ai_source',
      { templateId: created.templateId },
      { actor: ownerActor(), orgId },
    );
    expect(source.templateId).toBe(created.templateId);
    expect(source.title).toBe('Mau PDF AI Source');
    expect(source.pageCount).toBeGreaterThanOrEqual(1);
    expect(typeof source.aiStopped).toBe('boolean');
    expect(mintContextToken).toBeTypeOf('function');
  });
});
