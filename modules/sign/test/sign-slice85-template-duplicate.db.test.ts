// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration & security tests for eSign Slice 85 (#8635):
// 1-click template clone & variant builder via Runtime.execute('sign.template.create', { sourceTemplateId }).
// Covers:
// - Single-document & multi-document bundle cloning (document order, page counts, .docx source & merge variable union)
// - Role ID remapping across cloned template_field rows, preserving conditional visibility & Decimal formulas when
//   copyFieldLogic is true, and resetting conditions + converting formula fields to plain number fields when false
// - Clearing fixed_user_id and filtering template_approver rows when a previously assigned user is no longer an active writer
// - Never copying template_direct_link tokens/slugs or Public Hub listings (source live link stays untouched)
// - Cross-org 404 isolation and viewer 403 read-only enforcement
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
import { Runtime, contentGeneration, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import { signCommands, signManifest, signQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

interface TemplateDetailShape {
  template: {
    id: string;
    title: string;
    description: string | null;
    routingMode: 'parallel' | 'sequential';
    approvalMode?: 'sequential' | 'all' | 'any';
    status: 'draft' | 'active' | 'archived';
    inspectStatus: 'pending' | 'passed' | 'failed';
    pageCount: number | null;
    sourceFileId: string;
    sourceDocxFileId?: string | null;
    sourceDocxSha256?: string | null;
    mergeVariables?: string[];
    shareSummaryWithSigners?: boolean;
    sharedSummary?: {
      summaryText: string | null;
      keyTerms: Array<{ label: string; value: string; pageNumber?: number | null }>;
    } | null;
  };
  documents?: Array<{
    id: string | null;
    docIndex: number;
    title: string;
    fileId: string;
    sourceDocxFileId?: string | null;
    sourceDocxSha256?: string | null;
    mergeVariables?: string[];
    inspectStatus: string;
    pageCount: number | null;
  }>;
  roles: Array<{
    id: string;
    roleKey: string;
    signerRole: 'signer' | 'approver' | 'cc';
    roleLabel: string;
    routingOrder: number;
    deliveryMode: string;
    requireEmailOtp: boolean;
    fixedUserId: string | null;
  }>;
  fields: Array<{
    id: string;
    templateRoleId: string;
    roleKey: string;
    docIndex: number;
    fieldKey: string | null;
    fieldType: string;
    pageNumber: number;
    xNorm: number;
    yNorm: number;
    wNorm: number;
    hNorm: number;
    label: string | null;
    required: boolean;
    options: unknown;
    condition: {
      mode: 'all' | 'any';
      rules: Array<{ fieldKey: string; op: string; value?: string }>;
    } | null;
    formula: { expression: string; decimals: number; currency?: 'VND' | 'USD' | 'none' | null } | null;
  }>;
  approvers?: Array<{
    id: string;
    stepOrder: number;
    approverUserId: string;
  }>;
  directLink: {
    enabled: boolean;
    requireEmailOtp: boolean;
    listedOnPublicHub?: boolean;
  } | null;
}

suite('eSign Slice 85: 1-click template clone & variant builder on PostgreSQL 17 (#8635)', () => {
  const dbName = `ludy_test_sign_s85_dup_${Math.floor(Math.random() * 900_000 + 100_000)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let memberActiveA = '';
  let memberDowngradedA = '';
  let viewerA = '';
  let ownerB = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asSystem = (component: string) => ({ type: 'system' as const, component });

  async function ingestPdf(
    actorUserId: string,
    orgId: string,
    tag: string,
  ): Promise<{ fileId: string; sha256: string; sizeBytes: number }> {
    const bytes = Uint8Array.from(
      Buffer.from(
        `%PDF-1.4\n% sign-s85-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`,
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
    return { fileId, sha256, sizeBytes: bytes.byteLength };
  }

  async function ingestVerifiedDocxPair(
    actorUserId: string,
    orgId: string,
    tag: string,
    detectedVariables: string[],
    pageCount = 2,
  ): Promise<{
    pdfFileId: string;
    pdfSha256: string;
    docxFileId: string;
    docxSha256: string;
  }> {
    const pdf = await ingestPdf(actorUserId, orgId, `${tag}-rendered`);
    const docxBytes = Uint8Array.from(Buffer.from(`PK\x03\x04-docx-s85-${tag}`, 'utf8'));
    const docxSha256 = sha256Hex(docxBytes);
    const { fileId: docxFileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${tag}.docx`,
        contentType: DOCX_MIME,
        sizeBytes: docxBytes.byteLength,
        sha256: docxSha256,
        storageKey: fileKey(orgId, docxSha256),
        generation: contentGeneration(docxSha256),
        source: 'sign_template_docx',
      },
      { actor: asUser(actorUserId), orgId },
    );
    const jobId = randomUUID();
    await runtime.execute(
      'sign.docx_convert.request',
      {
        jobId,
        sha256: docxSha256,
        sizeBytes: docxBytes.byteLength,
      },
      { actor: asUser(actorUserId), orgId },
    );
    await workerRuntime.execute(
      'sign.docx_convert.complete',
      {
        jobId,
        ok: true,
        pdfSha256: pdf.sha256,
        pdfSizeBytes: pdf.sizeBytes,
        pageCount,
        detectedVariables,
      },
      { actor: asSystem('sign-worker'), orgId },
    );
    return {
      pdfFileId: pdf.fileId,
      pdfSha256: pdf.sha256,
      docxFileId,
      docxSha256,
    };
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, {
      ludy_app: 's85-app-pw',
      ludy_worker: 's85-worker-pw',
    });

    const loginUrl = (user: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = pw;
      return u.toString();
    };

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: loginUrl('ludy_app', 's85-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: loginUrl('ludy_worker', 's85-worker-pw'), max: 3 });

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
      issuer: 'sign-s85',
      subject: 'owner-a',
      email: 'owner-a@sign-s85.test',
      name: 'Owner A',
    });
    memberActiveA = await upsertIdentity(appDb, {
      issuer: 'sign-s85',
      subject: 'member-active-a',
      email: 'member-active@sign-s85.test',
      name: 'Member Active A',
    });
    memberDowngradedA = await upsertIdentity(appDb, {
      issuer: 'sign-s85',
      subject: 'member-downgraded-a',
      email: 'member-downgraded@sign-s85.test',
      name: 'Member Downgraded A',
    });
    viewerA = await upsertIdentity(appDb, {
      issuer: 'sign-s85',
      subject: 'viewer-a',
      email: 'viewer-a@sign-s85.test',
      name: 'Viewer A',
    });
    ownerB = await upsertIdentity(appDb, {
      issuer: 'sign-s85',
      subject: 'owner-b',
      email: 'owner-b@sign-s85.test',
      name: 'Owner B',
    });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Cong ty S85 A')).orgId;
    orgB = (await createOrg(runtime, asUser(ownerB), 'Cong ty S85 B')).orgId;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1::uuid, $2::uuid, 'member'),
              ($1::uuid, $3::uuid, 'member'),
              ($1::uuid, $4::uuid, 'viewer')`,
      [orgA, memberActiveA, memberDowngradedA, viewerA],
    );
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

  it('clones a single-doc template with role ID remapping, keeping or resetting field logic, and never copies direct_link or Public Hub listings', async () => {
    const file = await ingestPdf(ownerA, orgA, 'single-direct-link-source');

    const srcCreated = await runtime.execute<{ templateId: string }>(
      'sign.template.create',
      {
        title: 'Hop dong dich vu tieu chuan',
        description: 'Ap dung bang gia 2026',
        routingMode: 'sequential',
        subject: 'Moi ky hop dong dich vu',
        message: 'Vui long kiem tra va ky.',
        expiresInHours: 168,
        sourceFileId: file.fileId,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    await workerRuntime.execute(
      'sign.template.inspect_complete',
      {
        templateId: srcCreated.templateId,
        outcome: 'passed',
        pageCount: 2,
        pageDimensions: [
          { page: 1, widthPt: 595, heightPt: 842, rotation: 0 },
          { page: 2, widthPt: 595, heightPt: 842, rotation: 0 },
        ],
        detectedTags: [],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );

    const rolesRes = await runtime.execute<{ roles: Array<{ id: string; roleKey: string }> }>(
      'sign.template.roles_set',
      {
        templateId: srcCreated.templateId,
        roles: [
          {
            roleKey: 'khach_hang',
            signerRole: 'signer',
            roleLabel: 'Khach hang',
            routingOrder: 1,
            deliveryMode: 'email',
            requireEmailOtp: true,
          },
          {
            roleKey: 'ke_toan_cc',
            signerRole: 'cc',
            roleLabel: 'Ke toan nhan ban sao',
            routingOrder: 2,
            deliveryMode: 'email',
            requireEmailOtp: false,
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const signerRoleId = rolesRes.roles.find((r) => r.roleKey === 'khach_hang')!.id;

    await runtime.execute(
      'sign.template.fields_set',
      {
        templateId: srcCreated.templateId,
        fields: [
          {
            templateRoleId: signerRoleId,
            docIndex: 1,
            fieldKey: 'goi_dich_vu',
            fieldType: 'dropdown',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.15,
            wNorm: 0.3,
            hNorm: 0.05,
            label: 'Goi dich vu',
            required: true,
            options: ['Co ban', 'VIP'],
          },
          {
            templateRoleId: signerRoleId,
            docIndex: 1,
            fieldKey: 'so_luong',
            fieldType: 'number',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.25,
            wNorm: 0.25,
            hNorm: 0.05,
            label: 'So luong',
            required: true,
          },
          {
            templateRoleId: signerRoleId,
            docIndex: 1,
            fieldKey: 'ghi_chu_vip',
            fieldType: 'text',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.35,
            wNorm: 0.4,
            hNorm: 0.05,
            label: 'Ghi chu VIP',
            required: false,
            condition: {
              mode: 'all',
              rules: [
                {
                  fieldKey: 'goi_dich_vu',
                  op: 'equals',
                  value: 'VIP',
                },
              ],
            },
          },
          {
            templateRoleId: signerRoleId,
            docIndex: 1,
            fieldKey: 'thanh_tien',
            fieldType: 'formula',
            pageNumber: 2,
            xNorm: 0.1,
            yNorm: 0.2,
            wNorm: 0.3,
            hNorm: 0.05,
            label: 'Thanh tien',
            required: false,
            formula: {
              expression: 'so_luong * 1200',
              decimals: 0,
              currency: 'VND',
            },
          },
          {
            templateRoleId: signerRoleId,
            docIndex: 1,
            fieldKey: 'chu_ky_kh',
            fieldType: 'signature',
            pageNumber: 2,
            xNorm: 0.55,
            yNorm: 0.7,
            wNorm: 0.28,
            hNorm: 0.08,
            label: 'Chu ky khach hang',
            required: true,
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    await runtime.execute(
      'sign.template.shared_summary_set',
      {
        templateId: srcCreated.templateId,
        shareSummaryWithSigners: true,
        sharedSummary: {
          summaryText: 'Tom tat dieu khoan thanh toan theo dot.',
          keyTerms: [{ label: 'Chu ky thanh toan', value: '30 ngay', pageNumber: 1 }],
        },
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    await runtime.execute(
      'sign.template.update',
      { templateId: srcCreated.templateId, status: 'active' },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // Enable live Direct Signing Link + Public Hub listing on source template.
    const linkRes = await runtime.execute<{ enabled: boolean; token: string | null }>(
      'sign.template.direct_link_set',
      {
        templateId: srcCreated.templateId,
        enabled: true,
        requireEmailOtp: true,
        listedOnPublicHub: true,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(linkRes.enabled).toBe(true);
    expect(linkRes.token).toBeTruthy();

    // 1. Clone keeping conditional & formula rules (copyFieldLogic: true).
    const cloneWithLogic = await runtime.execute<{
      templateId: string;
      status: string;
      inspectStatus: string;
    }>(
      'sign.template.create',
      {
        title: 'Hop dong dich vu tieu chuan (ban sao VIP)',
        description: 'Bien the khach VIP nam moi',
        sourceTemplateId: srcCreated.templateId,
        copyFieldLogic: true,
      },
      { actor: asUser(memberActiveA), orgId: orgA },
    );

    expect(cloneWithLogic.templateId).not.toBe(srcCreated.templateId);
    expect(cloneWithLogic.status).toBe('active');
    expect(cloneWithLogic.inspectStatus).toBe('passed');

    const detailWithLogic = await runtime.query<TemplateDetailShape>(
      'sign.template.get',
      { templateId: cloneWithLogic.templateId },
      { actor: asUser(memberActiveA), orgId: orgA },
    );
    expect(detailWithLogic.template.title).toBe('Hop dong dich vu tieu chuan (ban sao VIP)');
    expect(detailWithLogic.template.description).toBe('Bien the khach VIP nam moi');
    expect(detailWithLogic.template.pageCount).toBe(2);
    expect(detailWithLogic.template.shareSummaryWithSigners).toBe(true);
    expect(detailWithLogic.template.sharedSummary?.summaryText).toBe(
      'Tom tat dieu khoan thanh toan theo dot.',
    );

    // Direct link & Public Hub binding must NEVER be copied onto the cloned variant.
    expect(detailWithLogic.directLink).toBeNull();
    const clonedLinkRows = await adminPool!.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM ludy_sign.template_direct_link WHERE org_id = $1 AND template_id = $2',
      [orgA, cloneWithLogic.templateId],
    );
    expect(Number(clonedLinkRows.rows[0]?.count ?? '0')).toBe(0);

    // Source template's live direct link & Public Hub listing stay completely intact.
    const srcAfterClone = await runtime.query<TemplateDetailShape>(
      'sign.template.get',
      { templateId: srcCreated.templateId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(srcAfterClone.directLink).toMatchObject({
      enabled: true,
      requireEmailOtp: true,
      listedOnPublicHub: true,
    });

    // Role IDs must be freshly minted and remapped across every cloned template_field.
    expect(detailWithLogic.roles).toHaveLength(2);
    const clonedSignerRole = detailWithLogic.roles.find((r) => r.roleKey === 'khach_hang')!;
    expect(clonedSignerRole.id).not.toBe(signerRoleId);
    expect(clonedSignerRole.requireEmailOtp).toBe(true);
    expect(detailWithLogic.fields).toHaveLength(5);
    for (const f of detailWithLogic.fields) {
      expect(f.templateRoleId).toBe(clonedSignerRole.id);
      expect(f.templateRoleId).not.toBe(signerRoleId);
    }

    const vipNoteField = detailWithLogic.fields.find((f) => f.fieldKey === 'ghi_chu_vip')!;
    expect(vipNoteField.condition).toEqual({
      mode: 'all',
      rules: [
        {
          fieldKey: 'goi_dich_vu',
          op: 'equals',
          value: 'VIP',
        },
      ],
    });
    const formulaField = detailWithLogic.fields.find((f) => f.fieldKey === 'thanh_tien')!;
    expect(formulaField.fieldType).toBe('formula');
    expect(formulaField.formula).toEqual({
      expression: 'so_luong * 1200',
      decimals: 0,
      currency: 'VND',
    });

    // 2. Clone with copyFieldLogic: false -> clears conditions and resets formula fields to plain number inputs.
    const cloneResetLogic = await runtime.execute<{ templateId: string; status: string }>(
      'sign.template.create',
      {
        title: 'Hop dong dich vu tieu chuan (khong cong thuc)',
        sourceTemplateId: srcCreated.templateId,
        copyFieldLogic: false,
      },
      { actor: asUser(memberActiveA), orgId: orgA },
    );
    const detailResetLogic = await runtime.query<TemplateDetailShape>(
      'sign.template.get',
      { templateId: cloneResetLogic.templateId },
      { actor: asUser(memberActiveA), orgId: orgA },
    );
    expect(detailResetLogic.fields).toHaveLength(5);
    for (const f of detailResetLogic.fields) {
      expect(f.condition).toBeNull();
      expect(f.formula).toBeNull();
    }
    const resetFormulaField = detailResetLogic.fields.find((f) => f.fieldKey === 'thanh_tien')!;
    expect(resetFormulaField.fieldType).toBe('number');
    expect(resetFormulaField.required).toBe(false);
    const dropdownField = detailResetLogic.fields.find((f) => f.fieldKey === 'goi_dich_vu')!;
    expect(dropdownField.options).toEqual(['Co ban', 'VIP']);
  });

  it('clones multi-document .docx + PDF bundles in exact order, clears stale fixed_user_id and approvers, and instantiates cleanly', async () => {
    const docx1 = await ingestVerifiedDocxPair(
      ownerA,
      orgA,
      'bundle-main-docx',
      ['ten_khach_hang', 'dia_chi_khach_hang'],
      2,
    );
    const docx2 = await ingestVerifiedDocxPair(
      ownerA,
      orgA,
      'bundle-appendix-docx',
      ['dia_chi_khach_hang', 'thoi_han_bao_hanh'],
      3,
    );

    const bundleSrc = await runtime.execute<{ templateId: string }>(
      'sign.template.create',
      {
        title: 'Bo hop dong va phu luc bao hanh',
        routingMode: 'sequential',
        sourceFileId: docx1.pdfFileId,
        sourceDocxFileId: docx1.docxFileId,
        sourceDocxSha256: docx1.docxSha256,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    await workerRuntime.execute(
      'sign.template.inspect_complete',
      {
        templateId: bundleSrc.templateId,
        outcome: 'passed',
        pageCount: 2,
        pageDimensions: [
          { page: 1, widthPt: 595, heightPt: 842, rotation: 0 },
          { page: 2, widthPt: 595, heightPt: 842, rotation: 0 },
        ],
        detectedTags: [],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );

    const addedDoc = await runtime.execute<{ documentId: string; docIndex: number }>(
      'sign.template.document.add',
      {
        templateId: bundleSrc.templateId,
        title: 'Phu luc bao hanh',
        sourceFileId: docx2.pdfFileId,
        sourceDocxFileId: docx2.docxFileId,
        sourceDocxSha256: docx2.docxSha256,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(addedDoc.docIndex).toBe(2);

    await workerRuntime.execute(
      'sign.template.inspect_complete',
      {
        templateId: bundleSrc.templateId,
        documentId: addedDoc.documentId,
        outcome: 'passed',
        pageCount: 3,
        pageDimensions: [
          { page: 1, widthPt: 595, heightPt: 842, rotation: 0 },
          { page: 2, widthPt: 595, heightPt: 842, rotation: 0 },
          { page: 3, widthPt: 595, heightPt: 842, rotation: 0 },
        ],
        detectedTags: [],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );

    const bundleRoles = await runtime.execute<{ roles: Array<{ id: string; roleKey: string }> }>(
      'sign.template.roles_set',
      {
        templateId: bundleSrc.templateId,
        roles: [
          {
            roleKey: 'dai_dien_a',
            signerRole: 'signer',
            roleLabel: 'Dai dien Ben A',
            routingOrder: 1,
            deliveryMode: 'email',
            requireEmailOtp: false,
            fixedUserId: memberActiveA,
          },
          {
            roleKey: 'truong_phong_cu',
            signerRole: 'approver',
            roleLabel: 'Truong phong duyet',
            routingOrder: 2,
            deliveryMode: 'email',
            requireEmailOtp: false,
            fixedUserId: memberDowngradedA,
          },
          {
            roleKey: 'doi_tac_b',
            signerRole: 'signer',
            roleLabel: 'Doi tac Ben B',
            routingOrder: 3,
            deliveryMode: 'email',
            requireEmailOtp: false,
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const roleA = bundleRoles.roles.find((r) => r.roleKey === 'dai_dien_a')!.id;
    const roleB = bundleRoles.roles.find((r) => r.roleKey === 'doi_tac_b')!.id;

    await runtime.execute(
      'sign.template.fields_set',
      {
        templateId: bundleSrc.templateId,
        fields: [
          {
            templateRoleId: roleA,
            docIndex: 1,
            fieldKey: 'chu_ky_a',
            fieldType: 'signature',
            pageNumber: 2,
            xNorm: 0.12,
            yNorm: 0.72,
            wNorm: 0.25,
            hNorm: 0.08,
            label: 'Chu ky Ben A',
            required: true,
          },
          {
            templateRoleId: roleB,
            docIndex: 2,
            fieldKey: 'chu_ky_b_phu_luc',
            fieldType: 'signature',
            pageNumber: 3,
            xNorm: 0.55,
            yNorm: 0.72,
            wNorm: 0.25,
            hNorm: 0.08,
            label: 'Chu ky Ben B phu luc',
            required: true,
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    await runtime.execute(
      'sign.template.approvers_set',
      {
        templateId: bundleSrc.templateId,
        approvalMode: 'sequential',
        approvers: [
          { userId: memberDowngradedA, stepOrder: 1 },
          { userId: memberActiveA, stepOrder: 2 },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    await runtime.execute(
      'sign.template.update',
      { templateId: bundleSrc.templateId, status: 'active' },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // Downgrade memberDowngradedA to viewer so they are no longer an active writer in orgA.
    await adminPool!.query(
      "UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1::uuid AND user_id = $2::uuid",
      [orgA, memberDowngradedA],
    );

    const clonedBundle = await runtime.execute<{
      templateId: string;
      status: string;
      inspectStatus: string;
    }>(
      'sign.template.create',
      {
        title: 'Bo hop dong va phu luc bao hanh (2027)',
        sourceTemplateId: bundleSrc.templateId,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    expect(clonedBundle.status).toBe('active');
    expect(clonedBundle.inspectStatus).toBe('passed');

    const detail = await runtime.query<TemplateDetailShape>(
      'sign.template.get',
      { templateId: clonedBundle.templateId },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // Multi-document order, .docx metadata, summed pageCount (2 + 3 = 5), and unioned merge variables preserved.
    expect(detail.template.pageCount).toBe(5);
    expect(detail.template.sourceDocxFileId).toBe(docx1.docxFileId);
    expect(detail.template.mergeVariables).toEqual([
      'ten_khach_hang',
      'dia_chi_khach_hang',
      'thoi_han_bao_hanh',
    ]);
    expect(detail.documents).toHaveLength(2);
    expect(detail.documents![0]).toMatchObject({
      docIndex: 1,
      fileId: docx1.pdfFileId,
      sourceDocxFileId: docx1.docxFileId,
      sourceDocxSha256: docx1.docxSha256,
      mergeVariables: ['ten_khach_hang', 'dia_chi_khach_hang'],
      pageCount: 2,
    });
    expect(detail.documents![1]).toMatchObject({
      docIndex: 2,
      title: 'Phu luc bao hanh',
      fileId: docx2.pdfFileId,
      sourceDocxFileId: docx2.docxFileId,
      sourceDocxSha256: docx2.docxSha256,
      mergeVariables: ['dia_chi_khach_hang', 'thoi_han_bao_hanh'],
      pageCount: 3,
    });

    // Active writer's fixedUserId kept; downgraded viewer's fixedUserId cleared to null instead of failing.
    const clonedRoleA = detail.roles.find((r) => r.roleKey === 'dai_dien_a')!;
    const clonedRoleDowngraded = detail.roles.find((r) => r.roleKey === 'truong_phong_cu')!;
    expect(clonedRoleA.fixedUserId).toBe(memberActiveA);
    expect(clonedRoleDowngraded.fixedUserId).toBeNull();

    // Fields preserved on docIndex 1 and docIndex 2 with remapped role IDs.
    expect(detail.fields).toHaveLength(2);
    expect(detail.fields.find((f) => f.fieldKey === 'chu_ky_a')?.docIndex).toBe(1);
    expect(detail.fields.find((f) => f.fieldKey === 'chu_ky_b_phu_luc')?.docIndex).toBe(2);

    // Pre-send approvers filtered to active non-disabled writers and renumbered sequentially.
    expect(detail.approvers).toEqual([
      expect.objectContaining({
        stepOrder: 1,
        approverUserId: memberActiveA,
      }),
    ]);

    // Cloned multi-doc .docx variant instantiates cleanly into a draft envelope.
    const instantiated = await runtime.execute<{ envelopeId: string; status: string }>(
      'sign.template.instantiate',
      {
        templateId: clonedBundle.templateId,
        title: 'Hop dong khach hang Minh Anh',
        autoSend: false,
        mergeValues: {
          ten_khach_hang: 'Cong ty Minh Anh',
          dia_chi_khach_hang: 'Quan 1, TP.HCM',
          thoi_han_bao_hanh: '24 thang',
        },
        recipients: [
          {
            roleKey: 'truong_phong_cu',
            name: 'Tran Bao',
            email: 'bao@sign-s85.test',
          },
          {
            roleKey: 'doi_tac_b',
            name: 'Nguyen Minh Anh',
            email: 'minhanh@partner.test',
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(instantiated.envelopeId).toBeTruthy();
    expect(instantiated.status).toBe('draft');
  });

  it('enforces tenant RLS isolation (cross-org 404) and viewer read-only denial (403)', async () => {
    const fileA = await ingestPdf(ownerA, orgA, 'rls-isolation-tpl');
    const tplA = await runtime.execute<{ templateId: string }>(
      'sign.template.create',
      {
        title: 'Mau noi bo Org A',
        sourceFileId: fileA.fileId,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // Cross-org clone attempt from orgB must fail with 404 SIGN_TEMPLATE_NOT_FOUND.
    await expect(
      runtime.execute(
        'sign.template.create',
        {
          title: 'Thu sao chep cheo to chuc',
          sourceTemplateId: tplA.templateId,
        },
        { actor: asUser(ownerB), orgId: orgB },
      ),
    ).rejects.toMatchObject({
      code: 'SIGN_TEMPLATE_NOT_FOUND',
      status: 404,
    });

    // Viewer in orgA cannot duplicate templates (403).
    await expect(
      runtime.execute(
        'sign.template.create',
        {
          title: 'Viewer thu nhan ban',
          sourceTemplateId: tplA.templateId,
        },
        { actor: asUser(viewerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
  });
});
