// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Wave 37A-1 (Slice 103, #11263):
// - sign.template.list_starters returns all 10 offline Vietnam SME starter templates and filters by category.
// - sign.template.install_starter creates ludy_sign.template + template_document + 2 roles + 6 preplaced fields
//   through Runtime.execute() with zero new migrations/tables.
// - Enforces SIGN_WRITERS RBAC (viewer rejected) and strict org_id tenant isolation.
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { DomainError, Runtime, contentGeneration, fileKey } from '@ludy/kernel-runtime';
import {
  renderVnSmeStarterPdf,
  signCommands,
  signManifest,
  signQueries,
} from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('eSign Wave 37A-1 Vietnam SME starter templates DB (#11263)', () => {
  const dbName = `ludy_test_sign_103_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let runtime: Runtime;

  let ownerAId = '';
  let viewerAId = '';
  let ownerBId = '';
  let orgAId = '';
  let orgBId = '';

  const asOwnerA = () => ({ type: 'user' as const, userId: ownerAId, aal: 'aal1' as const });
  const asViewerA = () => ({ type: 'user' as const, userId: viewerAId, aal: 'aal1' as const });
  const asOwnerB = () => ({ type: 'user' as const, userId: ownerBId, aal: 'aal1' as const });

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 's103-app-pw', ludy_worker: 's103-worker-pw' });

    const appUrlObj = new URL(adminUrl);
    appUrlObj.username = 'ludy_app';
    appUrlObj.password = 's103-app-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: appUrlObj.toString(), max: 6 });

    const appDb = createDb(appPool);
    runtime = new Runtime(appDb, { manifests: [kernelManifest.tables, signManifest.tables] })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerAId = await upsertIdentity(appDb, {
      issuer: 's103',
      subject: 'owner-a-103',
      email: 'owner-a@s103.test',
      name: 'Owner A',
    });
    viewerAId = await upsertIdentity(appDb, {
      issuer: 's103',
      subject: 'viewer-a-103',
      email: 'viewer-a@s103.test',
      name: 'Viewer A',
    });
    ownerBId = await upsertIdentity(appDb, {
      issuer: 's103',
      subject: 'owner-b-103',
      email: 'owner-b@s103.test',
      name: 'Owner B',
    });

    orgAId = (await createOrg(runtime, asOwnerA(), 'Org A 103')).orgId;
    orgBId = (await createOrg(runtime, asOwnerB(), 'Org B 103')).orgId;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')`,
      [orgAId, viewerAId],
    );
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const cleanupPool = createPool({ connectionString: ADMIN, max: 1 });
      await cleanupPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await cleanupPool.end();
    }
  }, 60_000);

  it('lists all 15 starters via sign.template.list_starters and filters by category', async () => {
    const all = await runtime.query<{ items: Array<{ key: string; category: string; fieldCount: number }> }>(
      'sign.template.list_starters',
      {},
      { actor: asViewerA(), orgId: orgAId },
    );
    expect(all.items).toHaveLength(15);
    expect(all.items.every((item) => item.fieldCount === 6)).toBe(true);

    const corporate = await runtime.query<{ items: Array<{ key: string }> }>(
      'sign.template.list_starters',
      { category: 'corporate' },
      { actor: asOwnerA(), orgId: orgAId },
    );
    expect(corporate.items.map((item) => item.key)).toEqual(['corporate_poa']);

    const internalTeam = await runtime.query<{ items: Array<{ key: string }> }>(
      'sign.template.list_starters',
      { category: 'internal_team' },
      { actor: asOwnerA(), orgId: orgAId },
    );
    expect(internalTeam.items.map((item) => item.key)).toEqual([
      'internal_advance_request',
      'employee_asset_handover',
      'internal_employee_nda',
      'company_handbook_ack',
      'internal_signing_auth',
    ]);
  });

  it('installs a starter template atomically via Runtime.execute with tenant isolation and RBAC', async () => {
    const rendered = renderVnSmeStarterPdf('quote_order', {
      ten_ben_a: 'Org A 103',
      dai_dien_ben_a: 'Owner A',
      ten_ben_b: 'Khách hàng B',
      dai_dien_ben_b: 'Nguyễn Văn B',
      hang_muc_bao_gia: 'Gói triển khai phần mềm',
      tong_gia_tri: '28.500.000 VND',
      dieu_kien_thanh_toan: 'Tạm ứng 50%',
      ngay_hieu_luc: '2026-12-21',
    });

    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: rendered.filename,
        contentType: 'application/pdf',
        sizeBytes: rendered.bytes.byteLength,
        sha256: rendered.sha256,
        storageKey: fileKey(orgAId, rendered.sha256),
        generation: contentGeneration(rendered.sha256),
        source: 'sign_document',
      },
      { actor: asOwnerA(), orgId: orgAId },
    );

    // Viewer cannot install a starter template.
    await expect(
      runtime.execute(
        'sign.template.install_starter',
        { key: 'quote_order', sourceFileId: fileId },
        { actor: asViewerA(), orgId: orgAId },
      ),
    ).rejects.toThrow(DomainError);

    // Org B cannot install using Org A's sourceFileId.
    await expect(
      runtime.execute(
        'sign.template.install_starter',
        { key: 'quote_order', sourceFileId: fileId },
        { actor: asOwnerB(), orgId: orgBId },
      ),
    ).rejects.toThrow(DomainError);

    // Activating before PDF inspection returns clean 409 SIGN_TEMPLATE_NOT_INSPECTED.
    await expect(
      runtime.execute(
        'sign.template.install_starter',
        { key: 'quote_order', sourceFileId: fileId, status: 'active' },
        { actor: asOwnerA(), orgId: orgAId },
      ),
    ).rejects.toThrow(DomainError);

    // Owner A installs cleanly.
    const installed = await runtime.execute<{
      templateId: string;
      starterKey: string;
      rolesCount: number;
      fieldsCount: number;
      pageCount: number;
      blankVariables: string[];
    }>(
      'sign.template.install_starter',
      {
        key: 'quote_order',
        sourceFileId: fileId,
        variableValues: {
          ten_ben_a: 'Org A 103',
          dai_dien_ben_a: 'Owner A',
          ten_ben_b: 'Khách hàng B',
          dai_dien_ben_b: 'Nguyễn Văn B',
          hang_muc_bao_gia: 'Gói triển khai phần mềm',
          tong_gia_tri: '28.500.000 VND',
          dieu_kien_thanh_toan: 'Tạm ứng 50%',
          ngay_hieu_luc: '2026-12-21',
        },
      },
      { actor: asOwnerA(), orgId: orgAId },
    );

    expect(installed.starterKey).toBe('quote_order');
    expect(installed.rolesCount).toBe(2);
    expect(installed.fieldsCount).toBe(6);
    expect(installed.pageCount).toBeGreaterThanOrEqual(1);
    expect(installed.blankVariables).toEqual([]);

    // Detail query in Org A returns template with 2 roles & 6 fields.
    const detail = await runtime.query<{
      template: { id: string; title: string };
      roles: Array<{ roleKey: string }>;
      fields: Array<{ fieldType: string }>;
    }>('sign.template.get', { templateId: installed.templateId }, { actor: asOwnerA(), orgId: orgAId });

    expect(detail.template.id).toBe(installed.templateId);
    expect(detail.roles.map((r) => r.roleKey)).toEqual(['r1', 'r2']);
    expect(detail.fields).toHaveLength(6);

    // Org B cannot read Org A's installed template.
    await expect(
      runtime.query('sign.template.get', { templateId: installed.templateId }, { actor: asOwnerB(), orgId: orgBId }),
    ).rejects.toThrow(DomainError);
  });
});
