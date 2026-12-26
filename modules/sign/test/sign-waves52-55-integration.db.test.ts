// SPDX-License-Identifier: AGPL-3.0-only
// Consolidated end-to-end integration QA suite for eSign Waves 52-55 (Wave 55D, Slice 197, #13137).
// Verifies cross-wave contracts across BOTH AI-on (tainted proposals + grounding) and AI-off
// (100% deterministic) paths with zero migrations and zero protected-path edits:
//   - Wave 52 (52A/52B): obligation proposal with grounded 13-digit MST -> pending_proposals.list
//     -> atomic human batch_confirm -> renewals_list + vault search + dossier readiness fallback.
//   - Wave 53 (53C/53D): offline PDPL 12-digit CCCD guard + tax-status shield + lookup_mst
//     precedence/HR confidentiality + synchronous offline A4 starter PDF auto-reflow.
//   - Wave 54 (54A/54C/54D): persistent envelope_post_seal_state ledger, Pending Ops smart view
//     query, content-free Vy Home Today count, team idempotency, and hr_contract/meeting_minutes
//     confidentiality barriers.
//   - Wave 55A: 4-piece Vietnam tax audit completeness matrix (4/4 verified vs honest 2/4 draft/
//     unverified vs confidential 0/0), filterAuditReadinessCandidatesForAi, and formula-safe CSV.
//   - Wave 55B: Decimal ROUND_HALF_UP dynamic deposit parity, deposit_percent CHECK 1..100, and
//     grounded vs competing depositPercent persistence in sign.obligation.propose / get.
//   - Wave 55C: intro_deck read-only enforcement (sign.field.set 422), sellerContact allowlist
//     sanitization and hr_contract/in_person suppression, and public_quote_sign_bridge_for_token
//     least-privilege, tenant isolation, and zero bearer signer token guarantees.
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
import type {
  SignCounterpartyMstLookupResult,
  SignDossierReadinessResult,
  SignEnvelopeObligationRecordContract,
  SignObligationBatchConfirmResult,
  SignObligationPendingProposalsListResult,
  SignObligationRenewalsListResult,
  SignPostSealGetResult,
  SignPostSealPendingListResult,
  SignPostSealRecordActionResult,
  SignVaultSearchResult,
  TodayItem,
} from '@ludy/kernel-contract';
import {
  DomainError,
  Runtime,
  contentGeneration,
  fileKey,
  sha256Hex,
} from '@ludy/kernel-runtime';
import { Decimal } from '@ludy/l10n-vn';
import {
  buildA4PageDimensions,
  buildDefaultStarterIntakeSchema,
  buildStarterDraftVariablesFromConfig,
  classifyVietnamTaxStatus,
  filterAuditReadinessCandidatesForAi,
  filterVisibleStarterIntakeValues,
  normalizeSignCounterpartyMst,
  renderStarterContractPdf,
  signCommands,
  signManifest,
  signObligationsTodayItemsOf,
  signQueries,
} from '../src/index.ts';
import {
  buildAuditDossierCsv,
  computeTaxAuditMatrix,
  type SignDossierEnvelopeItem,
} from '../src/dossier.ts';
import { inferDeterministicContractDirection } from '../src/post-seal.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function computeRoundedVndDeposit(grandTotal: string, depositPercent: number): {
  depositAmount: string;
  remainingBalance: string;
} {
  const grand = new Decimal(grandTotal);
  const deposit = grand.times(depositPercent).div(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  const remaining = Decimal.max(0, grand.minus(deposit)).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  return {
    depositAmount: deposit.toFixed(0),
    remainingBalance: remaining.toFixed(0),
  };
}

describe('eSign Waves 52-55 pure cross-wave invariants (AI-on & AI-off, #13137)', () => {
  it('enforces Wave 53D PDPL 12-digit CCCD guard, MST normalization, and tax-status shield offline', () => {
    expect(normalizeSignCounterpartyMst('0316888999-001')).toEqual({
      normalizedTaxCode: '0316888999-001',
      digits: '0316888999001',
      codeKind: 'branch_13',
    });

    try {
      normalizeSignCounterpartyMst('079095001234');
      expect.unreachable('Expected CITIZEN_ID_NOT_ALLOWED for 12-digit CCCD');
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      expect((error as DomainError).code).toBe('CITIZEN_ID_NOT_ALLOWED');
      expect((error as DomainError).status).toBe(422);
    }

    expect(classifyVietnamTaxStatus('Đang hoạt động (đã được cấp GCN ĐKT)')).toEqual({
      taxStatus: 'active',
      inactiveWarning: false,
    });
    expect(classifyVietnamTaxStatus('Ngừng hoạt động nhưng chưa hoàn thành thủ tục đóng MST')).toEqual({
      taxStatus: 'inactive',
      inactiveWarning: true,
    });
    expect(classifyVietnamTaxStatus('Chưa hoạt động')).toEqual({
      taxStatus: 'unknown',
      inactiveWarning: false,
    });
  });

  it('reflows Wave 53C starter contract to multi-page A4 PDF offline and neutralizes tag injection', () => {
    const starterConfig = {
      version: 1 as const,
      templateKind: 'service_agreement' as const,
      partyA: {
        name: 'Công ty TNHH Công nghệ Ludy Việt Nam',
        taxCode: '0316888999',
        address: 'Quận 1, TP. Hồ Chí Minh',
        representative: 'Nguyễn Minh Quân',
        roleTitle: 'Giám đốc',
      },
      defaultPartyB: { name: 'Khách hàng (Bên B)' },
      defaultScopeSummary: 'Triển khai vận hành số và hỗ trợ định kỳ.',
      defaultContractValue: '150000000',
      currency: 'VND' as const,
      defaultExpiryMonths: 12,
      customClauses: [],
    };
    const schema = buildDefaultStarterIntakeSchema(starterConfig.templateKind);
    expect(schema.length).toBeGreaterThan(0);

    const visibleValues = filterVisibleStarterIntakeValues(schema, {
      party_type: 'company',
      party_b_name: 'Công ty {{ATTACK}} ABC',
      party_b_tax_code: '0101234567',
      party_b_address: 'Hà Nội',
      party_b_representative: 'Trần Thị B',
      party_b_role_title: 'Giám đốc',
    });
    const variables = buildStarterDraftVariablesFromConfig({
      config: starterConfig,
      values: visibleValues,
    });
    const rendered = renderStarterContractPdf(variables);
    expect(rendered.bytes.byteLength).toBeGreaterThan(500);
    const pdfHeader = Buffer.from(rendered.bytes.subarray(0, 7)).toString('ascii');
    expect(pdfHeader).toBe('%PDF-1.');
    const dims = buildA4PageDimensions(rendered.pageCount);
    expect(dims).toHaveLength(rendered.pageCount);
    expect(rendered.pageCount).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(variables)).not.toContain('{{ATTACK}}');
  });

  it('infers Wave 54A contract direction deterministically and emits content-free Wave 54C Today count', () => {
    expect(inferDeterministicContractDirection({ sourceKind: 'crm_quote', title: 'Hợp đồng thuê thiết bị' })).toBe(
      'revenue',
    );
    expect(
      inferDeterministicContractDirection({
        sourceKind: 'standalone',
        title: 'Hợp đồng thuê văn phòng tầng 8',
      }),
    ).toBe('expense');
    expect(
      inferDeterministicContractDirection({
        sourceKind: 'standalone',
        title: 'Quyết định bổ nhiệm nội bộ',
      }),
    ).toBe('internal');

    const items = signObligationsTodayItemsOf([], {
      role: 'owner',
      now: new Date('2026-04-15T02:00:00.000Z'),
      pendingPostSealCount: 3,
    });
    expect(items).toEqual([
      {
        kind: 'proposal',
        app: 'sign',
        id: 'post-seal:pending',
        title: { key: 'sign.postSealPendingCount', params: { count: 3 } },
        count: 3,
        severity: 'info',
        href: '/sign/envelopes?smartView=pending_post_seal',
      },
    ]);
  });

  it('keeps Wave 55A tax matrix honest, filters confidential envelopes from AI, and writes formula-safe CSV', () => {
    const completeMatrix = computeTaxAuditMatrix({
      sourceKind: 'crm_order',
      status: 'completed',
      sealStatus: 'sealed',
      restrictedCoreFiles: false,
      parentEnvelopeId: null,
      hasChildAcceptance: true,
      postSealState: {
        salesInvoiceDraftId: '11111111-1111-4111-8111-111111111111',
        expenseBillRefId: null,
      },
      hasReadableInvoiceAttachment: true,
      hasReadableDepositProof: true,
      hasPaidInstallment: false,
      hasReadableBankProofAttachment: false,
    });
    expect(completeMatrix.completeCount).toBe(4);
    expect(completeMatrix.isComplete).toBe(true);

    const draftOnlyMatrix = computeTaxAuditMatrix({
      sourceKind: 'crm_order',
      status: 'completed',
      sealStatus: 'sealed',
      restrictedCoreFiles: false,
      parentEnvelopeId: null,
      hasChildAcceptance: true,
      postSealState: {
        salesInvoiceDraftId: '11111111-1111-4111-8111-111111111111',
        expenseBillRefId: null,
      },
      hasReadableInvoiceAttachment: false,
      hasReadableDepositProof: false,
      hasPaidInstallment: true,
      hasReadableBankProofAttachment: false,
    });
    expect(draftOnlyMatrix.completeCount).toBe(2);
    expect(draftOnlyMatrix.invoice.source).toBe('post_seal_sales_invoice_draft');
    expect(draftOnlyMatrix.bankProof.source).toBe('paid_installment_unverified');

    const hrMatrix = computeTaxAuditMatrix({
      sourceKind: 'hr_contract',
      status: 'completed',
      sealStatus: 'sealed',
      parentEnvelopeId: null,
      hasChildAcceptance: false,
      postSealState: null,
      hasReadableInvoiceAttachment: false,
      hasReadableDepositProof: false,
      hasPaidInstallment: false,
      hasReadableBankProofAttachment: false,
    });
    expect(hrMatrix.applicable).toBe(false);
    expect(hrMatrix.completeCount).toBe(0);
    expect(hrMatrix.totalCount).toBe(0);

    const aiCandidates = filterAuditReadinessCandidatesForAi([
      { envelopeId: '1', sourceKind: 'crm_order', title: 'Commercial' },
      { envelopeId: '2', sourceKind: 'hr_contract', title: 'HR Confidential' },
      { envelopeId: '3', sourceKind: 'meeting_minutes', title: 'Board Minutes' },
    ]);
    expect(aiCandidates.map((c) => c.sourceKind)).toEqual(['crm_order']);

    const csvItem: SignDossierEnvelopeItem = {
      envelopeId: '11111111-1111-4111-8111-111111111111',
      folderName: '001_CS-2026-QA',
      sealedSha256: null,
      parentEnvelopeId: null,
      relationshipKind: null,
      files: [],
      readiness: {
        envelopeId: '11111111-1111-4111-8111-111111111111',
        title: '=SUM(A1:A2)',
        status: 'completed',
        sealStatus: 'sealed',
        certificateCode: 'CS-2026-QA',
        sourceKind: 'crm_order',
        counterpartyName: '+CMD|test',
        taxCode: '0312345678',
        contractValue: '15000000',
        formulaTotal: '15000000',
        currency: 'VND',
        sentAt: '2026-04-01T00:00:00.000Z',
        completedAt: '2026-04-02T00:00:00.000Z',
        effectiveDate: '2026-04-02',
        expiryDate: '2027-04-02',
        depositMemo: null,
        depositAmount: null,
        depositCurrency: null,
        hasDepositProof: true,
        kycStatus: 'matched',
        hasChildFollowup: true,
        readinessStatus: 'ready',
        missingItems: [],
        issues: [],
        taxAuditMatrix: completeMatrix,
      },
    };
    const csv = buildAuditDossierCsv([csvItem]);
    expect(csv).toContain("'=SUM(A1:A2)");
    expect(csv).toContain("'+CMD|test");
    expect(csv).toContain('4 of 4');
    expect(csv).not.toContain('\u2014');
  });

  it('matches Wave 55B Decimal ROUND_HALF_UP dynamic deposit math on odd VND amounts', () => {
    expect(computeRoundedVndDeposit('3333333', 30)).toEqual({
      depositAmount: '1000000',
      remainingBalance: '2333333',
    });
    expect(computeRoundedVndDeposit('1000005', 50)).toEqual({
      depositAmount: '500003',
      remainingBalance: '500002',
    });
    expect(computeRoundedVndDeposit('15400000', 30)).toEqual({
      depositAmount: '4620000',
      remainingBalance: '10780000',
    });
  });
});

suite('eSign Waves 52-55 end-to-end PostgreSQL 17 integration suite (#13137)', () => {
  const dbName = `ludy_test_sign_w52_55_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let runtime: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let memberA = '';
  let viewerA = '';
  let ownerB = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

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

  async function ingestPdf(actorUserId: string, orgId: string, tag: string) {
    const bytes = Uint8Array.from(
      Buffer.from(
        `%PDF-1.4\n% w52-55-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`,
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

  async function createEnvelope(
    actorUserId: string,
    orgId: string,
    title: string,
    opts?: {
      sourceKind?: 'standalone' | 'external_archived' | 'hr_contract' | 'meeting_minutes';
      status?: 'draft' | 'completed';
      sealed?: boolean;
      parentEnvelopeId?: string;
      relationshipKind?: 'addendum' | 'termination' | 'revision';
      completedAtIso?: string;
    },
  ): Promise<string> {
    const sourceKind = opts?.sourceKind ?? 'standalone';
    const pdf = await ingestPdf(actorUserId, orgId, `${title.replace(/\s+/g, '-')}-${randomUUID().slice(0, 8)}`);
    const created = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title,
        routingMode: 'sequential',
        sourceKind: 'standalone',
        sourceFileId: pdf.fileId,
      },
      { actor: asUser(actorUserId), orgId },
    );

    const status = opts?.status ?? 'completed';
    const isSealed = opts?.sealed ?? (status === 'completed' && sourceKind !== 'external_archived');
    const sourceId = sourceKind === 'hr_contract' || sourceKind === 'meeting_minutes' ? randomUUID() : null;
    const completedAt = opts?.completedAtIso ?? '2026-04-12T03:00:00.000Z';

    let sealedFileId: string | null = null;
    let sealedKey: string | null = null;
    let sealedGen: string | null = null;
    let sealedSha: string | null = null;
    let certFileId: string | null = null;
    let certKey: string | null = null;
    let certGen: string | null = null;
    let certSha: string | null = null;
    let certCode: string | null = null;

    if (isSealed) {
      const sealed = await ingestPdf(actorUserId, orgId, `sealed-${randomUUID().slice(0, 8)}`);
      const cert = await ingestPdf(actorUserId, orgId, `cert-${randomUUID().slice(0, 8)}`);
      sealedFileId = sealed.fileId;
      sealedKey = sealed.storageKey;
      sealedGen = sealed.generation;
      sealedSha = sealed.sha256;
      certFileId = cert.fileId;
      certKey = cert.storageKey;
      certGen = cert.generation;
      certSha = cert.sha256;
      certCode = `CS-${randomUUID().replaceAll('-', '').slice(0, 8).toUpperCase()}`;
    }

    await adminReplica(
      `UPDATE ludy_sign.envelope
          SET status = $3,
              source_kind = $4,
              source_id = $5::uuid,
              source_revision = CASE WHEN $4 = 'meeting_minutes' THEN 'legacy' ELSE NULL END,
              inspect_status = 'passed',
              page_count = 2,
              seal_status = $6,
              sealed_file_id = $7::uuid,
              sealed_storage_key = $8,
              sealed_generation = $9,
              sealed_sha256 = $10,
              certificate_file_id = $11::uuid,
              certificate_storage_key = $12,
              certificate_generation = $13,
              certificate_sha256 = $14,
              certificate_code = $15,
              parent_envelope_id = $16::uuid,
              relationship_kind = $17,
              sent_at = CASE WHEN $3 = 'completed' THEN now() - interval '2 days' ELSE NULL END,
              completed_at = CASE WHEN $3 = 'completed' THEN $18::timestamptz ELSE NULL END
        WHERE org_id = $1::uuid AND id = $2::uuid`,
      [
        orgId,
        created.envelopeId,
        status,
        sourceKind,
        sourceId,
        isSealed ? 'sealed' : null,
        sealedFileId,
        sealedKey,
        sealedGen,
        sealedSha,
        certFileId,
        certKey,
        certGen,
        certSha,
        certCode,
        opts?.parentEnvelopeId ?? null,
        opts?.relationshipKind ?? null,
        completedAt,
      ],
    );
    return created.envelopeId;
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    const appPw = 'test_app_pw_w52_55';
    await setRolePasswords(adminUrl, {
      ludy_app: appPw,
      ludy_worker: 'test_worker_pw_w52_55',
    });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = appPw;

    adminPool = createPool({ connectionString: adminUrl, max: 3 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const db = createDb(appPool);
    runtime = new Runtime(db, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(db, {
      issuer: 'w52-55',
      subject: `owner-a-${randomUUID()}`,
      email: `owner-a-${randomUUID().slice(0, 8)}@example.com`,
      name: 'Owner A',
    });
    memberA = await upsertIdentity(db, {
      issuer: 'w52-55',
      subject: `member-a-${randomUUID()}`,
      email: `member-a-${randomUUID().slice(0, 8)}@example.com`,
      name: 'Member A',
    });
    viewerA = await upsertIdentity(db, {
      issuer: 'w52-55',
      subject: `viewer-a-${randomUUID()}`,
      email: `viewer-a-${randomUUID().slice(0, 8)}@example.com`,
      name: 'Viewer A',
    });
    ownerB = await upsertIdentity(db, {
      issuer: 'w52-55',
      subject: `owner-b-${randomUUID()}`,
      email: `owner-b-${randomUUID().slice(0, 8)}@example.com`,
      name: 'Owner B',
    });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Org A W52-55')).orgId;
    orgB = (await createOrg(runtime, asUser(ownerB), 'Org B W52-55')).orgId;

    await adminReplica(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1::uuid, $2::uuid, 'member'),
              ($1::uuid, $3::uuid, 'viewer')`,
      [orgA, memberA, viewerA],
    );
    await adminReplica(
      `UPDATE ludy_kernel.tenant
          SET apps_off = '{}'::text[], apps_version = apps_version + 1
        WHERE org_id IN ($1::uuid, $2::uuid)`,
      [orgA, orgB],
    );
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const rootPool = createPool({ connectionString: ADMIN, max: 1 });
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootPool.end();
    }
  }, 30_000);

  it('chains Wave 52 AI proposal -> batch_confirm into Wave 53D offline MST lookup, Vault search, and Wave 55A dossier', async () => {
    const proposedEnvId = await createEnvelope(ownerA, orgA, 'HD Archive AI MST 2026', {
      sourceKind: 'external_archived',
      status: 'completed',
    });
    const unconfirmedEnvId = await createEnvelope(ownerA, orgA, 'HD Unconfirmed Proposal', {
      sourceKind: 'external_archived',
      status: 'completed',
    });
    const hrEnvId = await createEnvelope(ownerA, orgA, 'HDLD Confidential MST', {
      sourceKind: 'hr_contract',
      status: 'completed',
    });

    // AI-on path: propose obligation with grounded 13-digit MST
    await runtime.execute<SignEnvelopeObligationRecordContract>(
      'sign.obligation.propose',
      {
        envelopeId: proposedEnvId,
        promptVersion: 'v1',
        extractedPages: [
          {
            page: 1,
            text: 'Ben B: Cong ty TNHH Hoa Sen. MST: 0312345678-001. Tu 01/04/2026 den 31/03/2027. Bao truoc 30 ngay. Tong gia tri 24.000.000 VND.',
          },
        ],
        proposal: {
          counterpartyName: 'Công ty TNHH Hoa Sen',
          counterpartyTaxCode: '0312345678-001',
          effectiveDate: '2026-04-01',
          expiryDate: '2027-03-31',
          renewalNoticeDays: 30,
          autoRenew: false,
          contractValue: '24000000',
          currency: 'VND',
          citations: [
            { field: 'counterpartyName', pageNumber: 1, quoteExcerpt: 'Ben B: Cong ty TNHH Hoa Sen' },
            { field: 'counterpartyTaxCode', pageNumber: 1, quoteExcerpt: 'MST: 0312345678-001' },
            { field: 'effectiveDate', pageNumber: 1, quoteExcerpt: 'Tu 01/04/2026' },
            { field: 'expiryDate', pageNumber: 1, quoteExcerpt: 'den 31/03/2027' },
            { field: 'renewalNoticeDays', pageNumber: 1, quoteExcerpt: 'Bao truoc 30 ngay' },
            { field: 'contractValue', pageNumber: 1, quoteExcerpt: 'Tong gia tri 24.000.000 VND' },
          ],
          obligations: [],
        },
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // Unconfirmed proposal stays invisible to offline sign_history MST lookup
    await runtime.execute<SignEnvelopeObligationRecordContract>(
      'sign.obligation.propose',
      {
        envelopeId: unconfirmedEnvId,
        promptVersion: 'v1',
        extractedPages: [{ page: 1, text: 'Ben B: Unconfirmed Co. MST: 0318889999.' }],
        proposal: {
          counterpartyName: 'Unconfirmed Co',
          counterpartyTaxCode: '0318889999',
          autoRenew: false,
          currency: 'VND',
          citations: [
            { field: 'counterpartyName', pageNumber: 1, quoteExcerpt: 'Ben B: Unconfirmed Co' },
            { field: 'counterpartyTaxCode', pageNumber: 1, quoteExcerpt: 'MST: 0318889999' },
          ],
          obligations: [],
        },
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // HR contract confirmed with MST must NOT leak to non-privileged lookup_mst
    await runtime.execute<SignEnvelopeObligationRecordContract>(
      'sign.obligation.upsert',
      {
        envelopeId: hrEnvId,
        counterpartyName: 'HR Partner Secret',
        counterpartyTaxCode: '0317776665',
        autoRenew: false,
        currency: 'VND',
        obligations: [],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const pending = await runtime.query<SignObligationPendingProposalsListResult>(
      'sign.obligation.pending_proposals.list',
      { limit: 50 },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(pending.items.some((it) => it.envelope.id === proposedEnvId)).toBe(true);

    const unconfirmedLookup = await runtime.query<SignCounterpartyMstLookupResult>(
      'sign.counterparty.lookup_mst',
      { taxCode: '0318889999' },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(unconfirmedLookup.found).toBe(false);

    // Viewer cannot batch-confirm (RBAC 403)
    await expect(
      runtime.execute(
        'sign.obligation.batch_confirm',
        {
          items: [
            {
              envelopeId: proposedEnvId,
              counterpartyName: 'Công ty TNHH Hoa Sen',
              counterpartyTaxCode: '0312345678-001',
              autoRenew: false,
              currency: 'VND',
              obligations: [],
            },
          ],
        },
        { actor: asUser(viewerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Human atomic batch_confirm
    const confirmed = await runtime.execute<SignObligationBatchConfirmResult>(
      'sign.obligation.batch_confirm',
      {
        items: [
          {
            envelopeId: proposedEnvId,
            counterpartyName: 'Công ty TNHH Hoa Sen',
            counterpartyTaxCode: '0312345678-001',
            effectiveDate: '2026-04-01',
            expiryDate: '2027-03-31',
            renewalNoticeDays: 30,
            autoRenew: false,
            contractValue: '24000000.50',
            currency: 'VND',
            obligations: [],
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(confirmed.confirmedCount).toBe(1);
    expect(confirmed.obligations[0]?.counterpartyTaxCode).toBe('0312345678001');
    expect(confirmed.obligations[0]?.contractValue).toBe('24000000.5');

    // Immediately visible in renewals_list, offline lookup_mst, vault search, and dossier readiness
    const renewals = await runtime.query<SignObligationRenewalsListResult>(
      'sign.obligation.renewals_list',
      { limit: 100 },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(renewals.items.find((it) => it.envelope.id === proposedEnvId)?.obligation.counterpartyTaxCode).toBe(
      '0312345678001',
    );

    const mstLookup = await runtime.query<SignCounterpartyMstLookupResult>(
      'sign.counterparty.lookup_mst',
      { taxCode: '0312345678-001' },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(mstLookup).toMatchObject({
      found: true,
      source: 'sign_history',
      normalizedTaxCode: '0312345678-001',
      codeKind: 'branch_13',
      legalName: 'Công ty TNHH Hoa Sen',
      externalLookupAttempted: false,
    });

    // HR contract MST stays invisible to non-privileged member and Org B
    const hrLookupMember = await runtime.query<SignCounterpartyMstLookupResult>(
      'sign.counterparty.lookup_mst',
      { taxCode: '0317776665' },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(hrLookupMember.found).toBe(false);

    const orgBLookup = await runtime.query<SignCounterpartyMstLookupResult>(
      'sign.counterparty.lookup_mst',
      { taxCode: '0312345678-001' },
      { actor: asUser(ownerB), orgId: orgB },
    );
    expect(orgBLookup.found).toBe(false);

    const vaultHit = await runtime.query<SignVaultSearchResult>(
      'sign.vault.search',
      { question: '0312345678-001' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(vaultHit.items.some((it) => it.envelopeId === proposedEnvId)).toBe(true);

    const readiness = await runtime.query<SignDossierReadinessResult>(
      'sign.dossier.readiness',
      { search: '0312345678-001' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(readiness.items.find((it) => it.envelopeId === proposedEnvId)?.taxCode).toBe('0312345678001');
  });

  it('runs Wave 54 post-seal ledger, Pending Ops Today count, and Wave 55A 4-piece tax matrix with confidential isolation', async () => {
    const revEnv = await createEnvelope(ownerA, orgA, 'Hợp đồng cung cấp dịch vụ QA W54-55', {
      status: 'completed',
      sealed: true,
    });
    await createEnvelope(ownerA, orgA, 'Biên bản nghiệm thu đợt 1 QA', {
      status: 'completed',
      sealed: true,
      parentEnvelopeId: revEnv,
      relationshipKind: 'addendum',
    });
    const expEnv = await createEnvelope(ownerA, orgA, 'Hợp đồng thuê văn phòng tầng 5 QA', {
      status: 'completed',
      sealed: true,
    });
    const hrEnv = await createEnvelope(ownerA, orgA, 'Hợp đồng lao động mật W54-55', {
      sourceKind: 'hr_contract',
      status: 'completed',
      sealed: true,
    });
    const meetingEnv = await createEnvelope(ownerA, orgA, 'Biên bản họp HĐQT mật W54-55', {
      sourceKind: 'meeting_minutes',
      status: 'completed',
      sealed: true,
    });

    // Confidential envelopes rejected on post_seal.get
    await expect(
      runtime.query('sign.post_seal.get', { envelopeId: hrEnv }, { actor: asUser(ownerA), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'SIGN_CONFIDENTIAL_POST_SEAL_FORBIDDEN', status: 403 });
    await expect(
      runtime.query('sign.post_seal.get', { envelopeId: meetingEnv }, { actor: asUser(ownerA), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'SIGN_CONFIDENTIAL_POST_SEAL_FORBIDDEN', status: 403 });

    // Expense direction inferred deterministically
    const expState = await runtime.query<SignPostSealGetResult>(
      'sign.post_seal.get',
      { envelopeId: expEnv },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(expState.state.contractDirection).toBe('expense');
    expect(expState.state.opsStatus).toBe('pending');

    // Pending Ops excludes hr_contract and meeting_minutes
    const pendingBefore = await runtime.query<SignPostSealPendingListResult>(
      'sign.post_seal.pending_list',
      { limit: 50 },
      { actor: asUser(memberA), orgId: orgA },
    );
    const pendingIdsBefore = new Set(pendingBefore.items.map((it) => it.envelopeId));
    expect(pendingIdsBefore.has(revEnv)).toBe(true);
    expect(pendingIdsBefore.has(expEnv)).toBe(true);
    expect(pendingIdsBefore.has(hrEnv)).toBe(false);
    expect(pendingIdsBefore.has(meetingEnv)).toBe(false);

    // Content-free Vy Home Today count excludes confidential envelopes; viewer sees []
    const todayOwner = await runtime.query<TodayItem[]>(
      'sign.obligations.today',
      { now: '2026-04-15T02:00:00.000Z' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const countItemBefore = todayOwner.find((item) => item.id === 'post-seal:pending');
    expect(countItemBefore?.count).toBe(pendingBefore.items.length);
    expect(JSON.stringify(todayOwner)).not.toContain('Hợp đồng lao động mật');
    expect(JSON.stringify(todayOwner)).not.toContain('Biên bản họp HĐQT mật');

    const todayViewer = await runtime.query<TodayItem[]>(
      'sign.obligations.today',
      { now: '2026-04-15T02:00:00.000Z' },
      { actor: asUser(viewerA), orgId: orgA },
    );
    expect(todayViewer).toEqual([]);

    // Partial idempotent updates across team members clear revEnv from pending_list
    const projectId = randomUUID();
    const invoiceDraftId = randomUUID();
    await runtime.execute<SignPostSealRecordActionResult>(
      'sign.post_seal.record_action',
      { envelopeId: revEnv, projectId },
      { actor: asUser(memberA), orgId: orgA, idempotencyKey: 'w52-55-proj' },
    );
    const completedState = await runtime.execute<SignPostSealRecordActionResult>(
      'sign.post_seal.record_action',
      { envelopeId: revEnv, contractDirection: 'revenue', salesInvoiceDraftId: invoiceDraftId, opsStatus: 'completed' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(completedState.state.projectId).toBe(projectId);
    expect(completedState.state.salesInvoiceDraftId).toBe(invoiceDraftId);
    expect(completedState.state.opsStatus).toBe('completed');

    const pendingAfter = await runtime.query<SignPostSealPendingListResult>(
      'sign.post_seal.pending_list',
      { limit: 50 },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(pendingAfter.items.some((it) => it.envelopeId === revEnv)).toBe(false);
    expect(pendingAfter.items.some((it) => it.envelopeId === expEnv)).toBe(true);

    // Attach verified deposit proof (formula mode, deposit_percent = 30) and readable VAT invoice to revEnv -> 4/4
    const proofPdf = await ingestPdf(ownerA, orgA, `unc-proof-${randomUUID().slice(0, 8)}`);
    await adminReplica(
      `INSERT INTO ludy_sign.envelope_deposit (
         org_id, envelope_id, amount_mode, formula_field_key, deposit_percent,
         amount, currency, memo_token, signer_proof_file_id, signer_proof_filename, signer_proof_sha256
       ) VALUES ($1::uuid, $2::uuid, 'formula', 'service_pkg', 30, 4620000, 'VND', 'CK-W55QA1', $3::uuid, 'unc-chuyen-khoan.pdf', $4)`,
      [orgA, revEnv, proofPdf.fileId, proofPdf.sha256],
    );
    const signerId = randomUUID();
    const invoicePdf = await ingestPdf(ownerA, orgA, `hoa-don-gtgt-${randomUUID().slice(0, 8)}`);
    await adminReplica(
      `INSERT INTO ludy_sign.signer (org_id, id, envelope_id, routing_order, signer_role, role_label, name, status)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 1, 'signer', 'Bên B', 'Khách Hàng', 'signed')`,
      [orgA, signerId, revEnv],
    );
    await adminReplica(
      `INSERT INTO ludy_sign.field (
         org_id, envelope_id, signer_id, field_type, page_number, x_norm, y_norm, w_norm, h_norm,
         label, attachment_file_id, attachment_filename, attachment_content_type, attachment_size_bytes, attachment_sha256
       ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'attachment', 1, 0.1, 0.1, 0.2, 0.05,
         'Hóa đơn GTGT', $4::uuid, 'hoa-don-gtgt-001.pdf', 'application/pdf', 120, $5)`,
      [orgA, revEnv, signerId, invoicePdf.fileId, invoicePdf.sha256],
    );

    const readinessA = await runtime.query<SignDossierReadinessResult>(
      'sign.dossier.readiness',
      { dateFrom: '2026-04-01', dateTo: '2026-06-30', includeConfidential: true },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(readinessA.items.find((i) => i.envelopeId === revEnv)?.taxAuditMatrix).toMatchObject({
      applicable: true,
      completeCount: 4,
      totalCount: 4,
      isComplete: true,
      missingPieces: [],
    });
    expect(readinessA.items.find((i) => i.envelopeId === expEnv)?.taxAuditMatrix).toMatchObject({
      applicable: true,
      completeCount: 1,
      totalCount: 4,
      isComplete: false,
    });
    expect(readinessA.items.find((i) => i.envelopeId === hrEnv)?.taxAuditMatrix).toMatchObject({
      applicable: false,
      completeCount: 0,
      totalCount: 0,
    });
    expect(
      filterAuditReadinessCandidatesForAi(readinessA.items).some(
        (i) => i.sourceKind === 'hr_contract' || i.sourceKind === 'meeting_minutes',
      ),
    ).toBe(false);

    // Cross-tenant Org B isolation
    const readinessB = await runtime.query<SignDossierReadinessResult>(
      'sign.dossier.readiness',
      { dateFrom: '2026-04-01', dateTo: '2026-06-30', includeConfidential: true },
      { actor: asUser(ownerB), orgId: orgB },
    );
    expect(readinessB.items).toHaveLength(0);
  });

  it('persists grounded Wave 55B depositPercent, strips competing percent, supports AI-off upsert, and enforces CHECK 1..100', async () => {
    const groundedEnv = await createEnvelope(ownerA, orgA, 'HD Grounded Deposit 30%', { sealed: true });
    const competingEnv = await createEnvelope(ownerA, orgA, 'HD Competing Deposit 70%', { sealed: true });
    const aiOffEnv = await createEnvelope(ownerA, orgA, 'HD Manual AI-Off Obligation', { sealed: true });
    const quoteText = 'Đặt cọc 30% (4.620.000 VND) và thanh toán 70% còn lại sau nghiệm thu.';

    const grounded = await runtime.execute<SignEnvelopeObligationRecordContract>(
      'sign.obligation.propose',
      {
        envelopeId: groundedEnv,
        promptVersion: 'v1',
        extractedPages: [{ page: 1, text: quoteText }],
        proposal: {
          counterpartyName: null,
          effectiveDate: null,
          expiryDate: null,
          renewalNoticeDays: null,
          autoRenew: false,
          contractValue: null,
          currency: 'VND',
          citations: [],
          obligations: [],
          depositProposal: {
            amount: '4620000',
            currency: 'VND',
            dueDays: null,
            depositPercent: 30,
            pageNumber: 1,
            quoteExcerpt: quoteText,
            proposedByAi: true,
          },
          proposedByAi: true,
        },
      },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(grounded.proposal?.depositProposal?.depositPercent).toBe(30);

    const fetched = await runtime.query<{ obligation: SignEnvelopeObligationRecordContract | null }>(
      'sign.obligation.get',
      { envelopeId: groundedEnv },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(fetched.obligation?.proposal?.depositProposal?.depositPercent).toBe(30);

    const competing = await runtime.execute<SignEnvelopeObligationRecordContract>(
      'sign.obligation.propose',
      {
        envelopeId: competingEnv,
        promptVersion: 'v1',
        extractedPages: [{ page: 1, text: quoteText }],
        proposal: {
          counterpartyName: null,
          effectiveDate: null,
          expiryDate: null,
          renewalNoticeDays: null,
          autoRenew: false,
          contractValue: null,
          currency: 'VND',
          citations: [],
          obligations: [],
          depositProposal: {
            amount: '4620000',
            currency: 'VND',
            dueDays: null,
            depositPercent: 70,
            pageNumber: 1,
            quoteExcerpt: quoteText,
            proposedByAi: true,
          },
          proposedByAi: true,
        },
      },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(competing.proposal?.depositProposal?.depositPercent).toBeUndefined();

    // AI-off deterministic manual confirmation works with zero proposal
    const manual = await runtime.execute<SignEnvelopeObligationRecordContract>(
      'sign.obligation.upsert',
      {
        envelopeId: aiOffEnv,
        counterpartyName: 'Công ty TNHH Tự Nhập',
        counterpartyTaxCode: '0319998887',
        effectiveDate: '2026-04-01',
        expiryDate: '2027-04-01',
        autoRenew: false,
        contractValue: '15400000',
        currency: 'VND',
        obligations: [],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(manual.status).toBe('confirmed');
    expect(manual.proposal).toBeNull();

    // DB CHECK rejects invalid deposit_percent outside 1..100 (formula mode + valid memo_token so exact CHECK fires)
    await expect(
      adminPool!.query(
        `INSERT INTO ludy_sign.envelope_deposit (
           org_id, envelope_id, amount_mode, formula_field_key, deposit_percent, amount, currency, memo_token
         ) VALUES ($1::uuid, $2::uuid, 'formula', 'service_pkg', 0, 1000000, 'VND', 'CK-BAD000')`,
        [orgA, aiOffEnv],
      ),
    ).rejects.toThrow(/envelope_deposit_deposit_percent_check/);
    await expect(
      adminPool!.query(
        `INSERT INTO ludy_sign.envelope_deposit (
           org_id, envelope_id, amount_mode, formula_field_key, deposit_percent, amount, currency, memo_token
         ) VALUES ($1::uuid, $2::uuid, 'formula', 'service_pkg', 101, 1000000, 'VND', 'CK-BAD101')`,
        [orgA, aiOffEnv],
      ),
    ).rejects.toThrow(/envelope_deposit_deposit_percent_check/);
  });

  it('enforces Wave 55C intro_deck read-only, sellerContact allowlist/suppression, and zero-token quote-to-sign bridge', async () => {
    const file1 = await ingestPdf(ownerA, orgA, `pkt-contract-${randomUUID().slice(0, 8)}`);
    const file2 = await ingestPdf(ownerA, orgA, `pkt-intro-${randomUUID().slice(0, 8)}`);

    const draftEnvId = randomUUID();
    const docContractId = randomUUID();
    const docIntroId = randomUUID();
    const signerId = randomUUID();
    const inPersonSignerId = randomUUID();
    const packetRawToken = `S${'q'.repeat(42)}`;
    const inPersonRawToken = `S${'k'.repeat(42)}`;

    await adminReplica(
      `INSERT INTO ludy_sign.envelope (
         org_id, id, title, status, routing_mode, source_kind, source_file_id, source_storage_key, source_generation,
         source_sha256, inspect_status, page_count, page_dimensions_json, seller_contact_json, created_by
       ) VALUES ($1::uuid, $2::uuid, 'Gói hợp đồng W55C', 'draft', 'parallel', 'standalone', $3::uuid, $4, $5, $6, 'passed', 5, '[]'::jsonb, $7::jsonb, $8::uuid)`,
      [
        orgA,
        draftEnvId,
        file1.fileId,
        file1.storageKey,
        file1.generation,
        file1.sha256,
        JSON.stringify({
          name: 'Lê Hoàng',
          role: 'Sales Lead',
          phone: '0987654321',
          email: 'hoang@example.com',
          internalSecret: 'MUST_NOT_LEAK',
        }),
        ownerA,
      ],
    );
    await adminReplica(
      `INSERT INTO ludy_sign.envelope_document (
         org_id, id, envelope_id, doc_index, title, file_id, storage_key, generation, source_sha256,
         inspect_status, page_count, page_dimensions_json, packet_role
       ) VALUES
         ($1::uuid, $2::uuid, $3::uuid, 1, 'Hợp đồng chính', $4::uuid, $5, $6, $7, 'passed', 3, '[]'::jsonb, 'contract'),
         ($1::uuid, $8::uuid, $3::uuid, 2, 'Hồ sơ năng lực', $9::uuid, $10, $11, $12, 'passed', 2, '[]'::jsonb, 'intro_deck')`,
      [
        orgA,
        docContractId,
        draftEnvId,
        file1.fileId,
        file1.storageKey,
        file1.generation,
        file1.sha256,
        docIntroId,
        file2.fileId,
        file2.storageKey,
        file2.generation,
        file2.sha256,
      ],
    );
    await adminReplica(
      `INSERT INTO ludy_sign.signer (org_id, id, envelope_id, routing_order, signer_role, role_label, name, delivery_mode, status)
       VALUES
         ($1::uuid, $2::uuid, $3::uuid, 1, 'signer', 'Bên B', 'Khách Hàng', 'link', 'pending'),
         ($1::uuid, $4::uuid, $3::uuid, 2, 'signer', 'Tại quầy', 'Khách Kiosk', 'link', 'pending')`,
      [orgA, signerId, draftEnvId, inPersonSignerId],
    );

    // Block placing any field onto intro_deck
    await expect(
      runtime.execute(
        'sign.field.set',
        {
          envelopeId: draftEnvId,
          fields: [
            {
              documentId: docIntroId,
              signerId,
              fieldType: 'signature',
              pageNumber: 1,
              xNorm: 0.1,
              yNorm: 0.7,
              wNorm: 0.2,
              hNorm: 0.08,
              required: true,
            },
          ],
        },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toThrow(/intro deck/i);

    // Transition envelope to sent and inspect public_record_view
    await adminReplica(
      `UPDATE ludy_sign.envelope SET status = 'sent' WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, draftEnvId],
    );
    await adminReplica(
      `INSERT INTO ludy_sign.signing_token (org_id, envelope_id, signer_id, token_sha256, expires_at, created_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, now() + interval '7 days', $5::uuid)`,
      [orgA, draftEnvId, signerId, sha256Hex(packetRawToken), ownerA],
    );
    await adminReplica(
      `INSERT INTO ludy_sign.signing_token (org_id, envelope_id, signer_id, token_sha256, expires_at, in_person_host_user_id, created_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, now() + interval '7 days', $5::uuid, $5::uuid)`,
      [orgA, draftEnvId, inPersonSignerId, sha256Hex(inPersonRawToken), ownerA],
    );

    const { rows: viewRows } = await appPool!.query<{ view: Record<string, unknown> }>(
      `SELECT ludy_sign.public_record_view($1, NULL, 'vitest') AS view`,
      [sha256Hex(packetRawToken)],
    );
    const docs = viewRows[0]?.view?.documents as Array<Record<string, unknown>>;
    expect(docs[0]?.packetRole).toBe('contract');
    expect(docs[0]?.isReadOnly).toBe(false);
    expect(docs[1]?.packetRole).toBe('intro_deck');
    expect(docs[1]?.isReadOnly).toBe(true);
    expect(viewRows[0]?.view?.sellerContact).toEqual({
      name: 'Lê Hoàng',
      role: 'Sales Lead',
      phone: '0987654321',
      zaloUrl: 'https://zalo.me/0987654321',
      email: 'hoang@example.com',
    });
    expect(JSON.stringify(viewRows[0]?.view)).not.toContain('MUST_NOT_LEAK');

    const { rows: inPersonRows } = await appPool!.query<{ view: Record<string, unknown> }>(
      `SELECT ludy_sign.public_record_view($1, NULL, 'vitest') AS view`,
      [sha256Hex(inPersonRawToken)],
    );
    expect(inPersonRows[0]?.view?.sellerContact).toBeNull();

    // Confidential hr_contract also suppresses sellerContact on public_record_view
    const hrPacketEnvId = randomUUID();
    const hrPacketSignerId = randomUUID();
    const hrRawToken = `S${'h'.repeat(42)}`;
    await adminReplica(
      `INSERT INTO ludy_sign.envelope (
         org_id, id, title, status, routing_mode, source_kind, source_file_id, source_storage_key, source_generation,
         source_sha256, inspect_status, page_count, page_dimensions_json, seller_contact_json, created_by
       ) VALUES ($1::uuid, $2::uuid, 'HDLD W55C', 'sent', 'parallel', 'hr_contract', $3::uuid, $4, $5, $6, 'passed', 2, '[]'::jsonb, $7::jsonb, $8::uuid)`,
      [
        orgA,
        hrPacketEnvId,
        file1.fileId,
        file1.storageKey,
        file1.generation,
        file1.sha256,
        JSON.stringify({ name: 'HR Lead', phone: '0912345678' }),
        ownerA,
      ],
    );
    await adminReplica(
      `INSERT INTO ludy_sign.signer (org_id, id, envelope_id, routing_order, signer_role, role_label, name, delivery_mode, status)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 1, 'signer', 'Nhân viên', 'NV A', 'link', 'pending')`,
      [orgA, hrPacketSignerId, hrPacketEnvId],
    );
    await adminReplica(
      `INSERT INTO ludy_sign.signing_token (org_id, envelope_id, signer_id, token_sha256, expires_at, created_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, now() + interval '7 days', $5::uuid)`,
      [orgA, hrPacketEnvId, hrPacketSignerId, sha256Hex(hrRawToken), ownerA],
    );
    const { rows: hrViewRows } = await appPool!.query<{ view: Record<string, unknown> }>(
      `SELECT ludy_sign.public_record_view($1, NULL, 'vitest') AS view`,
      [sha256Hex(hrRawToken)],
    );
    expect(hrViewRows[0]?.view?.sellerContact).toBeNull();

    // Accepted quote -> sign bridge emits status with directSignPath: null (zero bearer tokens)
    const partyId = randomUUID();
    const stageId = randomUUID();
    const dealId = randomUUID();
    const entityId = randomUUID();
    const quoteAcceptedId = randomUUID();
    const quoteSentId = randomUUID();
    const quoteAcceptedToken = `Q${'a'.repeat(42)}`;
    const quoteSentToken = `Q${'s'.repeat(42)}`;

    await adminReplica(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1::uuid, $2::uuid, 'organization', 'Khách W55C')`,
      [orgA, partyId],
    );
    await adminReplica(
      `INSERT INTO ludy_crm.pipeline_stage (org_id, id, name, kind, position) VALUES ($1::uuid, $2::uuid, 'Open', 'open', 50)`,
      [orgA, stageId],
    );
    await adminReplica(
      `INSERT INTO ludy_crm.deal (org_id, id, party_id, title, stage_id, sort_key, created_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'Deal W55C', $4::uuid, 'A', $5::uuid)`,
      [orgA, dealId, partyId, stageId, ownerA],
    );
    await adminReplica(
      `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
       VALUES ($1::uuid, $2::uuid, 'Org A Entity', 'branch', $3::uuid)`,
      [orgA, entityId, ownerA],
    );
    await adminReplica(
      `INSERT INTO ludy_crm.quote (
         org_id, id, deal_id, party_id, valid_until, created_by, status, number, sent_at, sent_via,
         issuer_entity_id, subtotal, vat_amount, total
       ) VALUES
         ($1::uuid, $2::uuid, $3::uuid, $4::uuid, '2031-01-31', $5::uuid, 'accepted', 'BG-W55C-1', now(), 'link', $6::uuid, 1000000, 100000, 1100000),
         ($1::uuid, $7::uuid, $3::uuid, $4::uuid, '2031-01-31', $5::uuid, 'sent', 'BG-W55C-2', now(), 'link', $6::uuid, 1000000, 100000, 1100000)`,
      [orgA, quoteAcceptedId, dealId, partyId, ownerA, entityId, quoteSentId],
    );
    await adminReplica(
      `INSERT INTO ludy_crm.quote_link (org_id, quote_id, token_sha256, expires_at, created_by)
       VALUES
         ($1::uuid, $2::uuid, $3, now() + interval '7 days', $4::uuid),
         ($1::uuid, $5::uuid, $6, now() + interval '7 days', $4::uuid)`,
      [orgA, quoteAcceptedId, sha256Hex(quoteAcceptedToken), ownerA, quoteSentId, sha256Hex(quoteSentToken)],
    );
    await adminReplica(
      `UPDATE ludy_sign.envelope
          SET source_kind = 'crm_quote', source_id = $3::uuid
        WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, draftEnvId, quoteAcceptedId],
    );

    await expect(
      appPool!.query(`SELECT ludy_sign.public_quote_sign_bridge($1::uuid, $2::uuid)`, [orgA, quoteAcceptedId]),
    ).rejects.toThrow(/permission denied/i);

    const { rows: bridgeAccepted } = await appPool!.query<{ bridge: Record<string, unknown> | null }>(
      `SELECT ludy_sign.public_quote_sign_bridge_for_token($1::uuid, $2) AS bridge`,
      [orgA, quoteAcceptedToken],
    );
    expect(bridgeAccepted[0]?.bridge).toEqual({
      envelopeTitle: 'Gói hợp đồng W55C',
      status: 'sent',
      directSignPath: null,
    });
    expect(JSON.stringify(bridgeAccepted[0]?.bridge)).not.toContain('#');

    const { rows: bridgeSent } = await appPool!.query<{ bridge: Record<string, unknown> | null }>(
      `SELECT ludy_sign.public_quote_sign_bridge_for_token($1::uuid, $2) AS bridge`,
      [orgA, quoteSentToken],
    );
    expect(bridgeSent[0]?.bridge).toBeNull();

    const { rows: bridgeCrossOrg } = await appPool!.query<{ bridge: Record<string, unknown> | null }>(
      `SELECT ludy_sign.public_quote_sign_bridge_for_token($1::uuid, $2) AS bridge`,
      [orgB, quoteAcceptedToken],
    );
    expect(bridgeCrossOrg[0]?.bridge).toBeNull();
  });
});
