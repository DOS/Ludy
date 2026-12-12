// SPDX-License-Identifier: AGPL-3.0-only
// DB tests for Wave 64b (#7930; Refs #7891) and Audit A4 (#8257; Refs #8165): ludy_finance.tax_filing_receipt
// - finance.tax_filing_receipt.record (R1, owner/admin or finance.vat.file, user-only, file-access gate, source/creator/entity scope, SHA-256 + MIME check)
// - finance.tax_filing_receipt.list (3-state filing lifecycle + amendment chain + verified-file filtering + tenant isolation)
// - finance.tax_filing_receipt.meta + financeMonthEnd.taxFilingReceipts.download RPC (kernel.file.get / can_read_sign_file gate + SHA-256 + magic-byte verification)
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  BlobIntegrityError,
  DomainError,
  Runtime,
  type BlobStore,
} from '@ludy/kernel-runtime';
import {
  financeCommands,
  financeQueries,
  readVerifiedTaxFilingReceipt,
  type TaxFilingReceiptListResult,
  type TaxFilingReceiptMeta,
  type TaxFilingReceiptRecordResult,
} from '@ludy/mod-finance';
import { createRpcHandler } from '../src/rpc.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function sha256Of(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

suite('finance.tax_filing_receipt (#7930, #8257)', () => {
  const dbName = `ludy_test_tax_receipt_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const identity = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@tax-receipt.test`,
      name: null,
    });

  async function setupOrg() {
    const owner = await identity('owner');
    const created = await createOrg(rt, asUser(owner), `Công ty Biên nhận ${randomUUID().slice(0, 6)}`);
    const { orgId, slug } = created;
    const member = await identity('member');
    const chief = await identity('chief');
    const viewer = await identity('viewer');
    await admin(async (c) => {
      await c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')",
        [orgId, member, chief, viewer],
      );
      await c.query(
        "INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'finance.chief_accountant', NULL, $3)",
        [orgId, chief, owner],
      );
    });
    const entity = await admin(async (c) => {
      const r = await c.query<{ id: string }>(
        'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
        [orgId],
      );
      return r.rows[0]?.id as string;
    });
    return { orgId, slug, owner, member, chief, viewer, entity };
  }

  async function seedFile(
    orgId: string,
    bytes: Uint8Array,
    contentType: string,
    filename: string,
    options?: {
      source?: string;
      createdBy?: string | null;
      uploadEntityId?: string | null;
      originalDeletedAt?: Date | null;
    },
  ): Promise<{ id: string; sha256: string; storageKey: string; generation: string }> {
    const id = randomUUID();
    const sha256 = sha256Of(bytes);
    const storageKey = `org/${orgId}/${sha256}`;
    const generation = `content:${sha256}`;
    const source = options?.source ?? 'upload';
    const createdBy = options && 'createdBy' in options ? options.createdBy : null;
    const uploadEntityId = options?.uploadEntityId ?? null;
    const originalDeletedAt = options?.originalDeletedAt ?? null;
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.file (
           org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes,
           source, created_by, upload_entity_id, original_deleted_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          orgId,
          id,
          sha256,
          storageKey,
          generation,
          filename,
          contentType,
          bytes.byteLength,
          source,
          createdBy,
          uploadEntityId,
          originalDeletedAt,
        ],
      ),
    );
    return { id, sha256, storageKey, generation };
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw' });
    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 2 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: financeCommands, queries: financeQueries });
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('records, amends, lists lifecycle states, verifies downloads, and enforces RBAC and tenant isolation', async () => {
    const orgA = await setupOrg();
    const orgB = await setupOrg();

    const pdfBytes = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n');
    const xmlBytes = new TextEncoder().encode('<?xml version="1.0" encoding="UTF-8"?><TBao>OK</TBao>');
    const file1 = await seedFile(orgA.orgId, pdfBytes, 'application/pdf', 'tb01-2026-09.pdf', {
      createdBy: orgA.owner,
    });
    const file2 = await seedFile(orgA.orgId, xmlBytes, 'application/xml', 'tb01-2026-09-bs1.xml', {
      createdBy: orgA.owner,
    });

    // Initial state: not_filed
    const initial = await rt.query<TaxFilingReceiptListResult>(
      'finance.tax_filing_receipt.list',
      { period: '2026-09', returnKind: 'vat_01_gtgt' },
      { actor: asUser(orgA.viewer), orgId: orgA.orgId },
    );
    expect(initial.filingStatus).toBe('not_filed');
    expect(initial.receipts).toHaveLength(0);

    // Member without finance.vat.file permission is refused
    await expect(
      rt.execute(
        'finance.tax_filing_receipt.record',
        {
          period: '2026-09',
          returnKind: 'vat_01_gtgt',
          fileId: file1.id,
          fileSha256: file1.sha256,
          fileName: 'tb01-2026-09.pdf',
          contentType: 'application/pdf',
          submittedOn: '2026-10-15',
        },
        { actor: asUser(orgA.member), orgId: orgA.orgId },
      ),
    ).rejects.toThrow(DomainError);

    // Mismatched SHA-256 is refused
    await expect(
      rt.execute(
        'finance.tax_filing_receipt.record',
        {
          period: '2026-09',
          returnKind: 'vat_01_gtgt',
          fileId: file1.id,
          fileSha256: '0'.repeat(64),
          fileName: 'tb01-2026-09.pdf',
          contentType: 'application/pdf',
          submittedOn: '2026-10-15',
        },
        { actor: asUser(orgA.owner), orgId: orgA.orgId },
      ),
    ).rejects.toThrow(DomainError);

    // Owner records original receipt
    const rec1 = await rt.execute<TaxFilingReceiptRecordResult>(
      'finance.tax_filing_receipt.record',
      {
        period: '2026-09',
        returnKind: 'vat_01_gtgt',
        fileId: file1.id,
        fileSha256: file1.sha256,
        fileName: 'tb01-2026-09.pdf',
        contentType: 'application/pdf',
        receiptNumber: 'TB01-2026-0001',
        submittedOn: '2026-10-15',
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(rec1.fileSha256).toBe(file1.sha256);

    // Owner records amended receipt superseding rec1
    const rec2 = await rt.execute<TaxFilingReceiptRecordResult>(
      'finance.tax_filing_receipt.record',
      {
        period: '2026-09',
        returnKind: 'vat_01_gtgt',
        fileId: file2.id,
        fileSha256: file2.sha256,
        fileName: 'tb01-2026-09-bs1.xml',
        contentType: 'application/xml',
        receiptNumber: 'TB01-2026-0002',
        submittedOn: '2026-10-18',
        supersedesReceiptId: rec1.receiptId,
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(rec2.supersedesReceiptId).toBe(rec1.receiptId);

    // List shows receipt_stored + both append-only rows with amendment link
    const listed = await rt.query<TaxFilingReceiptListResult>(
      'finance.tax_filing_receipt.list',
      { period: '2026-09', returnKind: 'vat_01_gtgt' },
      { actor: asUser(orgA.viewer), orgId: orgA.orgId },
    );
    expect(listed.filingStatus).toBe('receipt_stored');
    expect(listed.receipts).toHaveLength(2);
    const byId = new Map(listed.receipts.map((r) => [r.id, r]));
    expect(byId.get(rec1.receiptId)?.supersededByReceiptId).toBe(rec2.receiptId);
    expect(byId.get(rec2.receiptId)?.supersededByReceiptId).toBeNull();

    // Verified download via readVerifiedTaxFilingReceipt succeeds on intact bytes and fails on tampered bytes
    const meta = await rt.query<TaxFilingReceiptMeta>(
      'finance.tax_filing_receipt.meta',
      { receiptId: rec1.receiptId },
      { actor: asUser(orgA.viewer), orgId: orgA.orgId },
    );
    const intactStore: BlobStore = {
      put: async () => '1',
      get: async () => pdfBytes,
      delete: async () => {},
    };
    const downloaded = await readVerifiedTaxFilingReceipt(intactStore, meta);
    expect(Buffer.from(downloaded).toString('utf8')).toContain('%PDF-1.7');

    const tamperedStore: BlobStore = {
      put: async () => '1',
      get: async () => new TextEncoder().encode('%PDF-1.7\nTAMPERED\n'),
      delete: async () => {},
    };
    await expect(readVerifiedTaxFilingReceipt(tamperedStore, meta)).rejects.toThrow(BlobIntegrityError);

    // Cross-org isolation: orgB cannot see orgA's receipts
    const orgBList = await rt.query<TaxFilingReceiptListResult>(
      'finance.tax_filing_receipt.list',
      { period: '2026-09', returnKind: 'vat_01_gtgt' },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    expect(orgBList.receipts).toHaveLength(0);
    await expect(
      rt.query<TaxFilingReceiptMeta>(
        'finance.tax_filing_receipt.meta',
        { receiptId: rec1.receiptId },
        { actor: asUser(orgB.owner), orgId: orgB.orgId },
      ),
    ).rejects.toThrow(DomainError);
  });

  it('blocks sealed HR contracts, non-upload sources, cross-creator/cross-entity files, and enforces file gate on meta + RPC download (#8257)', async () => {
    const org = await setupOrg();

    // Create a second legal entity to verify cross-entity upload rejection
    const secondEntityId = randomUUID();
    await admin((c) =>
      c.query(
        "INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, $3, 'branch', $4)",
        [org.orgId, secondEntityId, 'Chi nhánh Miền Nam', org.owner],
      ),
    );

    const hrSourcePdf = new TextEncoder().encode('%PDF-1.7\nHR-CONTRACT-SOURCE-SECRET\n');
    const hrSealedPdf = new TextEncoder().encode('%PDF-1.7\nHR-CONTRACT-SEALED-SALARY-SECRET\n');
    const receiptPdf = new TextEncoder().encode('%PDF-1.7\nVALID-TAX-RECEIPT-2026-10\n');
    const otherUserPdf = new TextEncoder().encode('%PDF-1.7\nOTHER-USER-UPLOAD\n');
    const unattributedPdf = new TextEncoder().encode('%PDF-1.7\nSYSTEM-UNATTRIBUTED-UPLOAD\n');
    const emailPdf = new TextEncoder().encode('%PDF-1.7\nINBOUND-EMAIL-ATTACHMENT\n');
    const otherEntityPdf = new TextEncoder().encode('%PDF-1.7\nOTHER-ENTITY-UPLOAD\n');
    const deletedOriginalPdf = new TextEncoder().encode('%PDF-1.7\nDELETED-ORIGINAL-PDF\n');

    const hrSourceFile = await seedFile(org.orgId, hrSourcePdf, 'application/pdf', 'hdld-source.pdf', {
      source: 'sign_document',
      createdBy: org.owner,
    });
    const hrSealedFile = await seedFile(org.orgId, hrSealedPdf, 'application/pdf', 'hdld-sealed.pdf', {
      source: 'sign_sealed',
      createdBy: null,
    });
    // Seed a confidential hr_contract envelope owned by org.owner: can_read_sign_file is false for chief/viewer and true for owner
    const hrEnvelopeId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_sign.envelope (
           org_id, id, title, status, routing_mode, source_kind, source_id,
           source_file_id, source_storage_key, source_generation, source_sha256,
           sealed_file_id, sealed_storage_key, sealed_generation, sealed_sha256,
           inspect_status, created_by
         ) VALUES (
           $1::uuid, $2::uuid, 'HĐLĐ bảo mật', 'completed', 'parallel', 'hr_contract', $3::uuid,
           $4::uuid, $5, $6, $7,
           $8::uuid, $9, $10, $11,
           'passed', $12::uuid
         )`,
        [
          org.orgId,
          hrEnvelopeId,
          randomUUID(),
          hrSourceFile.id,
          hrSourceFile.storageKey,
          hrSourceFile.generation,
          hrSourceFile.sha256,
          hrSealedFile.id,
          hrSealedFile.storageKey,
          hrSealedFile.generation,
          hrSealedFile.sha256,
          org.owner,
        ],
      ),
    );

    const chiefOwnReceipt = await seedFile(org.orgId, receiptPdf, 'application/pdf', 'tb01-2026-10.pdf', {
      source: 'upload',
      createdBy: org.chief,
      uploadEntityId: org.entity,
    });
    const otherUserFile = await seedFile(org.orgId, otherUserPdf, 'application/pdf', 'private-upload.pdf', {
      source: 'upload',
      createdBy: org.owner,
    });
    const unattributedFile = await seedFile(org.orgId, unattributedPdf, 'application/pdf', 'system-upload.pdf', {
      source: 'upload',
      createdBy: null,
    });
    const emailFile = await seedFile(org.orgId, emailPdf, 'application/pdf', 'email-attach.pdf', {
      source: 'email',
      createdBy: null,
    });
    const otherEntityFile = await seedFile(org.orgId, otherEntityPdf, 'application/pdf', 'other-entity.pdf', {
      source: 'upload',
      createdBy: org.owner,
      uploadEntityId: secondEntityId,
    });
    const deletedOriginalFile = await seedFile(org.orgId, deletedOriginalPdf, 'application/pdf', 'deleted.pdf', {
      source: 'upload',
      createdBy: org.owner,
      originalDeletedAt: new Date('2026-10-01T00:00:00Z'),
    });

    // 1. Chief accountant (has finance.vat.file, fails can_read_sign_file on hr_contract) gets 404 parity on attach
    for (const restricted of [hrSealedFile, hrSourceFile]) {
      await expect(
        rt.execute(
          'finance.tax_filing_receipt.record',
          {
            period: '2026-10',
            returnKind: 'vat_01_gtgt',
            fileId: restricted.id,
            fileSha256: restricted.sha256,
            fileName: 'leaked.pdf',
            contentType: 'application/pdf',
            submittedOn: '2026-11-15',
          },
          { actor: asUser(org.chief), orgId: org.orgId },
        ),
      ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
    }

    // 2. Even owner (passes can_read_sign_file) cannot attach eSign/HR contract files or non-upload sources
    for (const disallowed of [hrSealedFile, hrSourceFile, emailFile]) {
      await expect(
        rt.execute(
          'finance.tax_filing_receipt.record',
          {
            period: '2026-10',
            returnKind: 'vat_01_gtgt',
            fileId: disallowed.id,
            fileSha256: disallowed.sha256,
            fileName: 'disallowed.pdf',
            contentType: 'application/pdf',
            submittedOn: '2026-11-15',
          },
          { actor: asUser(org.owner), orgId: org.orgId },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    }

    // 3. Creator scope: chief cannot attach owner's upload, and owner cannot attach unattributed upload
    await expect(
      rt.execute(
        'finance.tax_filing_receipt.record',
        {
          period: '2026-10',
          returnKind: 'vat_01_gtgt',
          fileId: otherUserFile.id,
          fileSha256: otherUserFile.sha256,
          fileName: 'other-user.pdf',
          contentType: 'application/pdf',
          submittedOn: '2026-11-15',
        },
        { actor: asUser(org.chief), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      rt.execute(
        'finance.tax_filing_receipt.record',
        {
          period: '2026-10',
          returnKind: 'vat_01_gtgt',
          fileId: unattributedFile.id,
          fileSha256: unattributedFile.sha256,
          fileName: 'unattributed.pdf',
          contentType: 'application/pdf',
          submittedOn: '2026-11-15',
        },
        { actor: asUser(org.owner), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // 4. Cross-entity upload_entity_id is refused
    await expect(
      rt.execute(
        'finance.tax_filing_receipt.record',
        {
          legalEntityId: org.entity,
          period: '2026-10',
          returnKind: 'vat_01_gtgt',
          fileId: otherEntityFile.id,
          fileSha256: otherEntityFile.sha256,
          fileName: 'other-entity.pdf',
          contentType: 'application/pdf',
          submittedOn: '2026-11-15',
        },
        { actor: asUser(org.owner), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // 5. Mismatched MIME type (PDF file declared as XML) is refused with 422, deleted original with 409
    await expect(
      rt.execute(
        'finance.tax_filing_receipt.record',
        {
          period: '2026-10',
          returnKind: 'vat_01_gtgt',
          fileId: chiefOwnReceipt.id,
          fileSha256: chiefOwnReceipt.sha256,
          fileName: 'tb01-2026-10.xml',
          contentType: 'application/xml',
          submittedOn: '2026-11-15',
        },
        { actor: asUser(org.chief), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'INVALID', status: 422 });

    await expect(
      rt.execute(
        'finance.tax_filing_receipt.record',
        {
          period: '2026-10',
          returnKind: 'vat_01_gtgt',
          fileId: deletedOriginalFile.id,
          fileSha256: deletedOriginalFile.sha256,
          fileName: 'deleted.pdf',
          contentType: 'application/pdf',
          submittedOn: '2026-11-15',
        },
        { actor: asUser(org.owner), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FILE_ORIGINAL_DELETED', status: 409 });

    // 6. Pre-existing legacy receipt row pointing to sealed HR contract fails closed on meta, list, and RPC download
    const legacyPoisonedReceiptId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.tax_filing_receipt (
           org_id, id, legal_entity_id, period, return_kind, file_id, file_sha256,
           file_name, content_type, submitted_on, recorded_by
         ) VALUES ($1, $2, $3, '2026-11', 'vat_01_gtgt', $4, $5, 'hdld-sealed.pdf', 'application/pdf', '2026-12-15', $6)`,
        [org.orgId, legacyPoisonedReceiptId, org.entity, hrSealedFile.id, hrSealedFile.sha256, org.owner],
      ),
    );

    // Non-privileged viewer gets 404 (can_read_sign_file gate); owner gets 403 (source gate)
    await expect(
      rt.query<TaxFilingReceiptMeta>(
        'finance.tax_filing_receipt.meta',
        { receiptId: legacyPoisonedReceiptId },
        { actor: asUser(org.viewer), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    await expect(
      rt.query<TaxFilingReceiptMeta>(
        'finance.tax_filing_receipt.meta',
        { receiptId: legacyPoisonedReceiptId },
        { actor: asUser(org.owner), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // List hides the poisoned row and does not mark the period receipt_stored
    const poisonedList = await rt.query<TaxFilingReceiptListResult>(
      'finance.tax_filing_receipt.list',
      { period: '2026-11', returnKind: 'vat_01_gtgt' },
      { actor: asUser(org.viewer), orgId: org.orgId },
    );
    expect(poisonedList.receipts).toHaveLength(0);
    expect(poisonedList.filingStatus).toBe('not_filed');

    // 7. End-to-end RPC download test: blocked for poisoned HR receipt, allowed for legitimate receipt
    const blobs = new Map<string, Uint8Array>([
      [hrSealedFile.storageKey, hrSealedPdf],
      [chiefOwnReceipt.storageKey, receiptPdf],
    ]);
    const memStore: BlobStore = {
      put: async () => '1',
      get: async (key) => {
        const hit = blobs.get(key);
        if (!hit) throw new Error(`missing blob ${key}`);
        return hit;
      },
      delete: async () => {},
    };
    const rpc = createRpcHandler(
      rt,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      null,
      undefined,
      null,
      memStore,
    );

    const callDownload = (userId: string, receiptId: string) =>
      rpc.handle(
        new Request('https://api.ludy-test.example/api/rpc/financeMonthEnd/taxFilingReceipts/download', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ json: { receiptId } }),
        }),
        {
          prefix: '/api/rpc',
          context: {
            user: {
              userId,
              email: 'user@tax-receipt.test',
              name: null,
              aal: 'aal2',
              sessionId: randomUUID(),
              mfaAt: Math.floor(Date.now() / 1000),
            },
            orgSlug: org.slug,
          },
        },
      );

    // Viewer and owner both fail closed on the poisoned HR contract receipt via RPC download
    const viewerPoisonedRes = await callDownload(org.viewer, legacyPoisonedReceiptId);
    expect(viewerPoisonedRes.matched).toBe(true);
    expect(viewerPoisonedRes.response?.status).toBe(404);
    expect(await viewerPoisonedRes.response?.text()).not.toContain('HR-CONTRACT-SEALED');

    const ownerPoisonedRes = await callDownload(org.owner, legacyPoisonedReceiptId);
    expect(ownerPoisonedRes.matched).toBe(true);
    expect(ownerPoisonedRes.response?.status).toBe(403);
    expect(await ownerPoisonedRes.response?.text()).not.toContain('HR-CONTRACT-SEALED');

    // Happy path: chief accountant records own uploaded receipt, viewer downloads verified PDF via RPC
    const validRec = await rt.execute<TaxFilingReceiptRecordResult>(
      'finance.tax_filing_receipt.record',
      {
        legalEntityId: org.entity,
        period: '2026-10',
        returnKind: 'vat_01_gtgt',
        fileId: chiefOwnReceipt.id,
        fileSha256: chiefOwnReceipt.sha256,
        fileName: 'tb01-2026-10.pdf',
        contentType: 'application/pdf',
        receiptNumber: 'TB01-2026-0010',
        submittedOn: '2026-11-15',
      },
      { actor: asUser(org.chief), orgId: org.orgId },
    );
    expect(validRec.fileId).toBe(chiefOwnReceipt.id);

    const viewerValidRes = await callDownload(org.viewer, validRec.receiptId);
    expect(viewerValidRes.matched).toBe(true);
    expect(viewerValidRes.response?.status).toBe(200);
    const payload = (await viewerValidRes.response?.json()) as {
      json: { receiptId: string; sha256: string; contentBase64: string };
    };
    expect(payload.json.receiptId).toBe(validRec.receiptId);
    expect(payload.json.sha256).toBe(chiefOwnReceipt.sha256);
    expect(Buffer.from(payload.json.contentBase64, 'base64').toString('utf8')).toContain('VALID-TAX-RECEIPT-2026-10');
  });
});
