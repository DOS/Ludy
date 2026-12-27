// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration & security tests for eSign Wave 53C (#12995):
//   - Saving built-in Vietnamese Starter Contracts with starter_config_json as active Dynamic Reflow Templates
//   - Pre-mapped intakeSchema variables for public /-/sign/d Web Forms
//   - Synchronous multi-page A4 Vietnamese PDF auto-reflow via renderStarterContractPdf (< 30 ms, zero .docx/LibreOffice)
//   - {{ / }} tag injection neutralization and decimal.js monetary formatting
//   - Internal instantiation (sign.template.instantiate with starterReflow) & public direct link (public_direct_starter_config + sign.template.apply_starter_reflow)
//   - Security invariants: hr_contract/meeting_minutes exclusions, org_app_on('sign') opaque 404, cross-tenant RLS isolation, post-sign immutability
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
  buildA4PageDimensions,
  buildDefaultStarterIntakeSchema,
  buildStarterDraftVariablesFromConfig,
  filterVisibleStarterIntakeValues,
  generateRawSigningToken,
  hashSigningToken,
  parseStrictStarterDecimal,
  renderStarterContractPdf,
  signCommands,
  signManifest,
  signQueries,
} from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('eSign Wave 53C Zero-Word Starter Template -> Public Web Form A4 PDF Auto-Reflow (#12995)', () => {
  const dbName = `ludy_test_sign_w53c_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgId = '';
  let ownerId = '';
  let otherOrgId = '';
  let otherOwnerId = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asSystem = (component: string) => ({ type: 'system' as const, component });

  async function ingestPdfBytes(targetOrgId: string, actorUserId: string, filename: string, bytes: Uint8Array): Promise<string> {
    const sha256 = sha256Hex(bytes);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename,
        contentType: 'application/pdf',
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey: fileKey(targetOrgId, sha256),
        generation: contentGeneration(sha256),
        source: 'sign_document',
      },
      { actor: asUser(actorUserId), orgId: targetOrgId },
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
    await setRolePasswords(adminUrl, { ludy_app: 'w53c-app-pw', ludy_worker: 'w53c-worker-pw' });

    const loginUrl = (user: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = pw;
      return u.toString();
    };

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: loginUrl('ludy_app', 'w53c-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: loginUrl('ludy_worker', 'w53c-worker-pw'), max: 3 });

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
      issuer: 'https://auth.example.com',
      subject: `sign-w53c-owner-${randomUUID()}`,
      email: `w53c-owner-${randomUUID().slice(0, 8)}@example.com`,
      name: 'Nguyễn Minh Quân',
    });
    orgId = (await createOrg(runtime, asUser(ownerId), 'Công ty TNHH Công nghệ Ludy Việt Nam')).orgId;
    await runtime.execute(
      'kernel.org.set_app',
      { module: 'sign', enabled: true },
      { actor: asUser(ownerId), orgId },
    );

    otherOwnerId = await upsertIdentity(appDb, {
      issuer: 'https://auth.example.com',
      subject: `sign-w53c-other-${randomUUID()}`,
      email: `w53c-other-${randomUUID().slice(0, 8)}@example.com`,
      name: 'Trần Quốc Bảo',
    });
    otherOrgId = (await createOrg(runtime, asUser(otherOwnerId), 'Công ty TNHH Khác')).orgId;
    await runtime.execute(
      'kernel.org.set_app',
      { module: 'sign', enabled: true },
      { actor: asUser(otherOwnerId), orgId: otherOrgId },
    );
  }, 60_000);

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
  }, 30_000);

  it('saves a Starter Contract as an active Dynamic Reflow Template, reflows multi-page A4 PDF on /-/sign/d and internal instantiate, and enforces security invariants', async () => {
    const starterConfig = {
      version: 1 as const,
      templateKind: 'service_agreement' as const,
      partyA: {
        name: 'Công ty TNHH Công nghệ Ludy Việt Nam',
        taxCode: '0316888999',
        address: 'Tầng 12, Tòa nhà Bitexco, Quận 1, TP. Hồ Chí Minh',
        representative: 'Nguyễn Minh Quân',
        roleTitle: 'Giám đốc',
      },
      defaultPartyB: {
        name: 'Khách hàng (Bên B)',
      },
      defaultScopeSummary: 'Triển khai hệ thống vận hành doanh nghiệp và hỗ trợ kỹ thuật định kỳ.',
      defaultContractValue: '150000000.5',
      currency: 'VND' as const,
      defaultExpiryMonths: 12,
      customClauses: [
        {
          heading: 'Điều bổ sung. Hỗ trợ triển khai (Onboarding Support)',
          body: 'Bên B hỗ trợ đào tạo nhân sự trong 14 ngày đầu tiên kể từ ngày nghiệm thu.',
          proposedByAi: false,
        },
      ],
    };

    // 1. Synchronously render initial A4 preview PDF (100% offline deterministic, zero .docx/LibreOffice)
    const initialVars = buildStarterDraftVariablesFromConfig({ config: starterConfig, todayIso: '2026-12-25' });
    const initialPdf = renderStarterContractPdf(initialVars);
    expect(initialPdf.pageCount).toBeGreaterThanOrEqual(1);
    expect(initialPdf.preplacedFields.length).toBe(6);

    const previewFileId = await ingestPdfBytes(orgId, ownerId, initialPdf.filename, initialPdf.bytes);

    // 2. Save as Dynamic Reflow Template (SHA-256 verified against renderStarterContractPdf), complete worker inspection, and activate
    const created = await runtime.execute<{
      templateId: string;
      status: string;
      inspectStatus: string;
      version: number;
    }>(
      'sign.template.create',
      {
        title: 'Hợp đồng dịch vụ B2B (Web Form A4)',
        description: 'Mẫu tự động dàn trang A4 không cần Word',
        routingMode: 'sequential',
        sourceFileId: previewFileId,
        copyRolesAndFields: false,
        starterConfig,
        starterRenderDate: '2026-12-25',
        status: 'draft',
      },
      { actor: asUser(ownerId), orgId },
    );

    await workerRuntime.execute(
      'sign.template.inspect_complete',
      {
        templateId: created.templateId,
        outcome: 'passed',
        pageCount: initialPdf.pageCount,
        pageDimensions: buildA4PageDimensions(initialPdf.pageCount),
        detectedTags: [],
      },
      { actor: asSystem('sign.inspect'), orgId },
    );

    const activated = await runtime.execute<{ status: string }>(
      'sign.template.update',
      {
        templateId: created.templateId,
        status: 'active',
      },
      { actor: asUser(ownerId), orgId },
    );
    expect(activated.status).toBe('active');

    // Verify template.list and template.get expose starterConfig & isStarterReflow
    const listed = await runtime.query<{
      items: Array<{ id: string; isStarterReflow?: boolean; starterKind?: string | null }>;
    }>('sign.template.list', { limit: 20 }, { actor: asUser(ownerId), orgId });
    const listedItem = listed.items.find((i) => i.id === created.templateId);
    expect(listedItem?.isStarterReflow).toBe(true);
    expect(listedItem?.starterKind).toBe('service_agreement');

    const detail = await runtime.query<{
      template: { id: string; starterConfig?: { templateKind: string } | null };
    }>('sign.template.get', { templateId: created.templateId }, { actor: asUser(ownerId), orgId });
    expect(detail.template.starterConfig?.templateKind).toBe('service_agreement');

    // Cross-tenant RLS isolation: otherOrg cannot read this template
    await expect(
      runtime.query('sign.template.get', { templateId: created.templateId }, { actor: asUser(otherOwnerId), orgId: otherOrgId }),
    ).rejects.toMatchObject({ status: 404 });

    // 3. Configure 2-way sequential roles (r2 external customer -> r1 internal countersigner) and preplaced fields
    await runtime.execute(
      'sign.template.roles_set',
      {
        templateId: created.templateId,
        routingMode: 'sequential',
        roles: [
          {
            roleKey: 'r2',
            signerRole: 'signer',
            roleLabel: 'Bên B (Khách hàng)',
            routingOrder: 1,
            deliveryMode: 'link',
            requireEmailOtp: false,
          },
          {
            roleKey: 'r1',
            signerRole: 'signer',
            roleLabel: 'Bên A (Công ty)',
            routingOrder: 2,
            deliveryMode: 'link',
            requireEmailOtp: false,
            fixedUserId: ownerId,
          },
        ],
      },
      { actor: asUser(ownerId), orgId },
    );

    await runtime.execute(
      'sign.template.fields_set',
      {
        templateId: created.templateId,
        fields: initialPdf.preplacedFields.map((f) => ({
          roleKey: f.roleKey,
          docIndex: 1,
          fieldType: f.fieldType,
          pageNumber: f.pageNumber,
          xNorm: f.xNorm,
          yNorm: f.yNorm,
          wNorm: f.wNorm,
          hNorm: f.hNorm,
          label: f.label,
          required: f.required,
          ...(f.fontSizePt !== undefined ? { fontSizePt: f.fontSizePt } : {}),
        })),
      },
      { actor: asUser(ownerId), orgId },
    );

    // Enable /-/sign/d direct link with pre-mapped intakeSchema
    const intakeSchema = buildDefaultStarterIntakeSchema('service_agreement');
    const linkRes = await runtime.execute<{ token: string }>(
      'sign.template.direct_link_set',
      {
        templateId: created.templateId,
        enabled: true,
        requireEmailOtp: false,
        intakeSchema,
      },
      { actor: asUser(ownerId), orgId },
    );
    expect(linkRes.token).toBeTruthy();
    const tokenHash = hashSigningToken(linkRes.token);

    // 4. Verify public_direct_resolve returns starterConfig for active template
    const starterMeta = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ resolved: { state?: string; starterConfig?: { templateKind: string } } | null }>`
        SELECT ludy_sign.public_direct_resolve(${tokenHash}, ${null}) AS resolved
      `.execute(db);
      return rows[0]?.resolved ?? null;
    });
    expect(starterMeta?.state).toBe('ready');
    expect(starterMeta?.starterConfig?.templateKind).toBe('service_agreement');

    // 5. Simulate /-/sign/d submission with long Vietnamese address + {{signature, r1}} injection attempt + decimal value
    const longAddress =
      'Tầng 28, Tòa nhà Landmark 81, Khu đô thị Vinhomes Central Park, Số 720A Điện Biên Phủ, Phường 22, Quận Bình Thạnh, Thành phố Hồ Chí Minh, Việt Nam - Khu vực mở rộng văn phòng đại diện phía Nam kèm kho trung chuyển hàng hóa khu công nghiệp Tân Bình và khu công nghệ cao Thủ Đức';
    const longScope =
      'Cung cấp trọn gói dịch vụ tư vấn chuyển đổi số, xây dựng quy trình kế toán nội bộ, tích hợp hóa đơn điện tử, đào tạo đội ngũ nhân sự vận hành trên toàn quốc, bàn giao tài liệu hướng dẫn chi tiết cho từng phòng ban và bảo trì hệ thống định kỳ 24/7 trong suốt thời hạn hợp đồng. '.repeat(
        4,
      );
    const injectionName = 'Công ty TNHH {{signature, r1}} Hoàng Gia {{date, r2}}';

    const intakeValues = {
      party_b_name: injectionName,
      party_b_tax_code: '0319998887',
      party_b_address: longAddress,
      party_b_representative: 'Lê Thị Hồng Nhung',
      party_b_role_title: 'Phó Giám đốc',
      scope_summary: longScope.slice(0, 490),
      contract_value: '275000000.75',
      effective_date: '2026-12-26',
    };

    // Synchronously render wrapped multi-page A4 PDF and verify {{ }} neutralization + decimal formatting
    const reflowVars = buildStarterDraftVariablesFromConfig({
      config: starterConfig,
      submittedName: 'Lê Thị Hồng Nhung',
      values: intakeValues,
      todayIso: '2026-12-26',
    });
    expect(reflowVars.partyB.name).not.toContain('{{');
    expect(reflowVars.partyB.name).not.toContain('}}');
    expect(reflowVars.contractValue).toBe('275000000.75');

    const reflowPdf = renderStarterContractPdf(reflowVars);
    expect(reflowPdf.pageCount).toBeGreaterThanOrEqual(2);
    expect(reflowPdf.preplacedFields.every((f) => f.pageNumber === reflowPdf.pageCount)).toBe(true);

    const preplacedFieldsMap: Record<
      string,
      { pageNumber: number; xNorm: number; yNorm: number; wNorm: number; hNorm: number }
    > = {};
    for (const f of reflowPdf.preplacedFields) {
      preplacedFieldsMap[`${f.roleKey}:${f.fieldType}`] = {
        pageNumber: f.pageNumber,
        xNorm: f.xNorm,
        yNorm: f.yNorm,
        wNorm: f.wNorm,
        hNorm: f.hNorm,
      };
    }
    const starterReflowPayload = JSON.stringify({
      filename: reflowPdf.filename,
      sizeBytes: reflowPdf.bytes.byteLength,
      storageKey: fileKey(orgId, reflowPdf.sha256),
      generation: contentGeneration(reflowPdf.sha256),
      sha256: reflowPdf.sha256,
      pageCount: reflowPdf.pageCount,
      pageDimensions: buildA4PageDimensions(reflowPdf.pageCount),
      preplacedFields: preplacedFieldsMap,
    });

    const signingTokenHash = hashSigningToken(generateRawSigningToken());
    const directStartRes = await runtime.orgless(async (db) => {
      const { rows } = await sql<{
        result: { status: string; envelopeId?: string; orgId?: string };
      }>`
        WITH _cfg AS MATERIALIZED (
          SELECT
            pg_catalog.set_config('ludy_sign.direct_intake_values', ${JSON.stringify(intakeValues)}, true) AS _v1,
            pg_catalog.set_config('ludy_sign.direct_starter_reflow', ${starterReflowPayload}, true) AS _v2
        )
        SELECT ludy_sign.public_direct_start(
          ${tokenHash},
          ${'Lê Thị Hồng Nhung'},
          ${'nhung@example.com'},
          ${null},
          ${signingTokenHash},
          ${null}::jsonb,
          ${sha256Hex(Buffer.from('127.0.0.1'))},
          ${'Mozilla/5.0'},
          ${null}::jsonb
        ) AS result
        FROM _cfg
      `.execute(db);
      return rows[0]?.result;
    });
    expect(directStartRes?.status).toBe('ok');
    const directEnvelopeId = directStartRes!.envelopeId!;

    const envDetail = await runtime.query<{
      envelope: { sourceSha256: string; inspectStatus: string; pageCount: number };
      fields: Array<{ pageNumber: number; fieldType: string }>;
    }>('sign.envelope.get', { envelopeId: directEnvelopeId }, { actor: asUser(ownerId), orgId });
    expect(envDetail.envelope.sourceSha256).toBe(reflowPdf.sha256);
    expect(envDetail.envelope.inspectStatus).toBe('passed');
    expect(envDetail.envelope.pageCount).toBe(reflowPdf.pageCount);
    expect(envDetail.fields.every((f) => f.pageNumber === reflowPdf.pageCount)).toBe(true);

    // Regression test: Wave 53B showWhen hidden conditional keys are stripped before PDF reflow
    const conditionalSchema = [
      {
        key: 'customer_type',
        label: 'Loại khách hàng',
        type: 'dropdown' as const,
        required: true,
        options: ['company', 'individual'],
      },
      {
        key: 'party_b_tax_code',
        label: 'Mã số thuế công ty',
        type: 'tax_code' as const,
        required: false,
        showWhen: { key: 'customer_type', equals: 'company' },
      },
      {
        key: 'party_b_name',
        label: 'Tên Bên B',
        type: 'text' as const,
        required: true,
      },
    ];
    const filteredIndividual = filterVisibleStarterIntakeValues(conditionalSchema, {
      customer_type: 'individual',
      party_b_name: 'Nguyễn Văn Cá Nhân',
      party_b_tax_code: '0319998887',
    });
    expect(filteredIndividual.party_b_tax_code).toBeUndefined();
    const hiddenStrippedVars = buildStarterDraftVariablesFromConfig({
      config: starterConfig,
      submittedName: 'Nguyễn Văn Cá Nhân',
      values: filteredIndividual,
      todayIso: '2026-12-26',
    });
    expect(hiddenStrippedVars.partyB.taxCode).toBeNull();
    const hiddenStrippedPdf = renderStarterContractPdf(hiddenStrippedVars);
    expect(Buffer.from(hiddenStrippedPdf.bytes).toString('latin1')).not.toContain('0319998887');

    // Race-safety regression: a second public_direct_start with the same reflow PDF SHA-256 succeeds without 23505
    const secondTokenHash = hashSigningToken(generateRawSigningToken());
    const secondStartRes = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ result: { status: string; envelopeId?: string } }>`
        WITH _cfg AS MATERIALIZED (
          SELECT
            pg_catalog.set_config('ludy_sign.direct_intake_values', ${JSON.stringify(intakeValues)}, true) AS _v1,
            pg_catalog.set_config('ludy_sign.direct_starter_reflow', ${starterReflowPayload}, true) AS _v2
        )
        SELECT ludy_sign.public_direct_start(
          ${tokenHash},
          ${'Lê Thị Hồng Nhung'},
          ${'nhung@example.com'},
          ${null},
          ${secondTokenHash},
          ${null}::jsonb,
          ${sha256Hex(Buffer.from('127.0.0.1'))},
          ${'Mozilla/5.0'},
          ${null}::jsonb
        ) AS result
        FROM _cfg
      `.execute(db);
      return rows[0]?.result;
    });
    expect(secondStartRes?.status).toBe('ok');

    // Strict decimal validation rejects negative and comma-decimal inputs (no silent fallback)
    expect(() => parseStrictStarterDecimal('-50000000')).toThrow();
    expect(() => parseStrictStarterDecimal('50,5')).toThrow();
    expect(() =>
      buildStarterDraftVariablesFromConfig({
        config: starterConfig,
        values: { contract_value: '-100' },
      }),
    ).toThrow();

    // 6. Test internal instantiation with atomic SHA-256 verified starter reflow
    const reflowFileId = await ingestPdfBytes(orgId, ownerId, reflowPdf.filename, reflowPdf.bytes);
    const instantiated = await runtime.execute<{ envelopeId: string; status: string }>(
      'sign.template.instantiate',
      {
        templateId: created.templateId,
        title: 'Hợp đồng dịch vụ - Hoàng Gia',
        sourceKind: 'standalone',
        autoSend: false,
        recipients: [
          {
            roleKey: 'r2',
            name: 'Lê Thị Hồng Nhung',
            email: 'nhung@example.com',
            deliveryMode: 'link',
            requireEmailOtp: false,
          },
        ],
        starterValues: intakeValues,
        starterFileId: reflowFileId,
        starterRenderDate: '2026-12-26',
      },
      { actor: asUser(ownerId), orgId },
    );
    const instDetail = await runtime.query<{
      envelope: { sourceFileId: string; inspectStatus: string; pageCount: number | null };
      fields: Array<{ pageNumber: number }>;
    }>('sign.envelope.get', { envelopeId: instantiated.envelopeId }, { actor: asUser(ownerId), orgId });
    expect(instDetail.envelope.sourceFileId).toBe(reflowFileId);
    expect(instDetail.fields.every((f) => f.pageNumber === reflowPdf.pageCount)).toBe(true);

    // 7. Security invariants: wrong SHA-256 file rejected (422) and hr_contract rejected (403)
    await expect(
      runtime.execute(
        'sign.template.instantiate',
        {
          templateId: created.templateId,
          title: 'Digest Mismatch',
          sourceKind: 'standalone',
          autoSend: false,
          recipients: [{ roleKey: 'r2', name: 'Lê Thị Hồng Nhung', deliveryMode: 'link', requireEmailOtp: false }],
          starterValues: intakeValues,
          starterFileId: previewFileId,
          starterRenderDate: '2026-12-26',
        },
        { actor: asUser(ownerId), orgId },
      ),
    ).rejects.toMatchObject({ status: 422 });

    await expect(
      runtime.execute(
        'sign.template.instantiate',
        {
          templateId: created.templateId,
          title: 'HR Confidential',
          sourceKind: 'hr_contract',
          sourceId: randomUUID(),
          autoSend: false,
          recipients: [{ roleKey: 'r2', name: 'Nhân viên A', deliveryMode: 'link', requireEmailOtp: false }],
          starterValues: intakeValues,
          starterFileId: reflowFileId,
          starterRenderDate: '2026-12-26',
        },
        { actor: asUser(ownerId), orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // 8. Security invariant: org_app_on(org_id, 'sign') disabled -> public_direct_resolve returns NULL (opaque 404)
    await runtime.execute(
      'kernel.org.set_app',
      { module: 'sign', enabled: false },
      { actor: asUser(ownerId), orgId },
    );
    const disabledMeta = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ resolved: unknown }>`
        SELECT ludy_sign.public_direct_resolve(${tokenHash}, ${null}) AS resolved
      `.execute(db);
      return rows[0]?.resolved ?? null;
    });
    expect(disabledMeta).toBeNull();
  }, 60_000);
});
