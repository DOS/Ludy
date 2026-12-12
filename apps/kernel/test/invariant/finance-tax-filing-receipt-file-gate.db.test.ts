// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for Audit A4 (#8257; Refs #8165): tax filing receipt file access gate and binding.
// Keep this directory self-contained: import only package/app code under test and ./fixtures/.
// Proves:
//   1. Sealed/source HR contract files (failing ludy_sign.can_read_sign_file) cannot be attached (404 parity),
//      and even owners who pass can_read_sign_file cannot attach non-upload sources (sign_sealed, sign_document, email).
//   2. Creator scope (file.created_by === ctx.actor.userId on record; file.created_by === receipt.recorded_by on list/meta)
//      and legal-entity scope (upload_entity_id) are strictly enforced.
//   3. Pre-existing legacy poisoned receipts (HR sealed contract, cross-creator upload, deleted original, or mismatched MIME)
//      fail closed across meta, list (never counting toward receipt_stored), and RPC download without leaking bytes.
//   4. Legitimate user-uploaded PDF receipts attach (including uppercase UUID normalization) and stream cleanly via RPC download.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, type BlobStore } from '@ludy/kernel-runtime';
import {
  financeCommands,
  financeQueries,
  type TaxFilingReceiptListResult,
  type TaxFilingReceiptMeta,
  type TaxFilingReceiptRecordResult,
} from '@ludy/mod-finance';
import { createRpcHandler } from '../../src/rpc.ts';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function sha256Of(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

suite('tax filing receipt file access gate invariants (#8257)', () => {
  const dbName = `ludy_test_tax_rcpt_gate_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  const identity = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@inv8257.test`,
      name: null,
    });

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
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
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
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end().catch(() => undefined);
    }

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw' }, dbIds);

    const app = new URL(adminUrl);
    app.username = dbIds.roleName('ludy_app');
    app.password = 'test-app-pw';
    pool = createDbPool({ connectionString: app.toString(), max: 4 }, dbIds);
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end().catch(() => undefined);
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await root.end().catch(() => undefined);
    }
  });

  it('refuses sealed HR contracts, non-upload sources, cross-creator/cross-entity uploads, and legacy poisoned links across record, list, meta, and RPC download', async () => {
    const owner = await identity('owner');
    const created = await createOrg(rt, asUser(owner), `Công ty Gate ${randomUUID().slice(0, 6)}`);
    const { orgId, slug } = created;
    const chief = await identity('chief');
    const viewer = await identity('viewer');
    await admin(async (c) => {
      await c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')",
        [orgId, chief, viewer],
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

    const secondEntityId = randomUUID();
    await admin((c) =>
      c.query(
        "INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, $3, 'branch', $4)",
        [orgId, secondEntityId, 'Chi nhánh Miền Nam', owner],
      ),
    );

    const hrSourcePdf = new TextEncoder().encode('%PDF-1.7\nHR-CONTRACT-SOURCE-SECRET\n');
    const hrSealedPdf = new TextEncoder().encode('%PDF-1.7\nHR-CONTRACT-SEALED-SALARY-SECRET\n');
    const receiptPdf = new TextEncoder().encode('%PDF-1.7\nVALID-TAX-RECEIPT-2026-10\n');
    const otherUserPdf = new TextEncoder().encode('%PDF-1.7\nOTHER-USER-PRIVATE-UPLOAD-SECRET\n');
    const unattributedPdf = new TextEncoder().encode('%PDF-1.7\nSYSTEM-UNATTRIBUTED-UPLOAD\n');
    const emailPdf = new TextEncoder().encode('%PDF-1.7\nINBOUND-EMAIL-ATTACHMENT\n');
    const otherEntityPdf = new TextEncoder().encode('%PDF-1.7\nOTHER-ENTITY-UPLOAD\n');
    const deletedOriginalPdf = new TextEncoder().encode('%PDF-1.7\nDELETED-ORIGINAL-PDF\n');

    const hrSourceFile = await seedFile(orgId, hrSourcePdf, 'application/pdf', 'hdld-source.pdf', {
      source: 'sign_document',
      createdBy: owner,
    });
    const hrSealedFile = await seedFile(orgId, hrSealedPdf, 'application/pdf', 'hdld-sealed.pdf', {
      source: 'sign_sealed',
      createdBy: null,
    });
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
          orgId,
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
          owner,
        ],
      ),
    );

    const chiefOwnReceipt = await seedFile(orgId, receiptPdf, 'application/pdf', 'tb01-2026-10.pdf', {
      source: 'upload',
      createdBy: chief,
      uploadEntityId: entity,
    });
    const ownerPrivateUpload = await seedFile(orgId, otherUserPdf, 'application/pdf', 'private-upload.pdf', {
      source: 'upload',
      createdBy: owner,
    });
    const unattributedFile = await seedFile(orgId, unattributedPdf, 'application/pdf', 'system-upload.pdf', {
      source: 'upload',
      createdBy: null,
    });
    const emailFile = await seedFile(orgId, emailPdf, 'application/pdf', 'email-attach.pdf', {
      source: 'email',
      createdBy: null,
    });
    const otherEntityFile = await seedFile(orgId, otherEntityPdf, 'application/pdf', 'other-entity.pdf', {
      source: 'upload',
      createdBy: owner,
      uploadEntityId: secondEntityId,
    });
    const deletedOriginalFile = await seedFile(orgId, deletedOriginalPdf, 'application/pdf', 'deleted.pdf', {
      source: 'upload',
      createdBy: owner,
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
          { actor: asUser(chief), orgId },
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
          { actor: asUser(owner), orgId },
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
          fileId: ownerPrivateUpload.id,
          fileSha256: ownerPrivateUpload.sha256,
          fileName: 'other-user.pdf',
          contentType: 'application/pdf',
          submittedOn: '2026-11-15',
        },
        { actor: asUser(chief), orgId },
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
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // 4. Cross-entity upload_entity_id is refused
    await expect(
      rt.execute(
        'finance.tax_filing_receipt.record',
        {
          legalEntityId: entity,
          period: '2026-10',
          returnKind: 'vat_01_gtgt',
          fileId: otherEntityFile.id,
          fileSha256: otherEntityFile.sha256,
          fileName: 'other-entity.pdf',
          contentType: 'application/pdf',
          submittedOn: '2026-11-15',
        },
        { actor: asUser(owner), orgId },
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
        { actor: asUser(chief), orgId },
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
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'FILE_ORIGINAL_DELETED', status: 409 });

    // 6. Pre-existing legacy poisoned rows fail closed on meta, list (never receipt_stored), and RPC download:
    //    (a) sealed HR contract; (b) cross-creator upload (recorded_by = chief, file.created_by = owner);
    //    (c) deleted original; (d) mismatched stored vs declared MIME type.
    const legacyHrReceiptId = randomUUID();
    const legacyCrossCreatorReceiptId = randomUUID();
    const legacyDeletedReceiptId = randomUUID();
    const legacyBadMimeReceiptId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_finance.tax_filing_receipt (
           org_id, id, legal_entity_id, period, return_kind, file_id, file_sha256,
           file_name, content_type, submitted_on, recorded_by
         ) VALUES
           ($1, $2, $3, '2026-11', 'vat_01_gtgt', $4, $5, 'hdld-sealed.pdf', 'application/pdf', '2026-12-15', $6),
           ($1, $7, $3, '2026-11', 'vat_01_gtgt', $8, $9, 'owner-private.pdf', 'application/pdf', '2026-12-15', $10),
           ($1, $11, $3, '2026-11', 'vat_01_gtgt', $12, $13, 'deleted.pdf', 'application/pdf', '2026-12-15', $6),
           ($1, $14, $3, '2026-11', 'vat_01_gtgt', $15, $16, 'mismatched.xml', 'application/xml', '2026-12-15', $10)`,
        [
          orgId,
          legacyHrReceiptId,
          entity,
          hrSealedFile.id,
          hrSealedFile.sha256,
          owner,
          legacyCrossCreatorReceiptId,
          ownerPrivateUpload.id,
          ownerPrivateUpload.sha256,
          chief,
          legacyDeletedReceiptId,
          deletedOriginalFile.id,
          deletedOriginalFile.sha256,
          legacyBadMimeReceiptId,
          chiefOwnReceipt.id,
          chiefOwnReceipt.sha256,
        ],
      );
    });

    // HR sealed contract: viewer gets 404 (can_read_sign_file gate); owner gets 403 (source gate)
    await expect(
      rt.query<TaxFilingReceiptMeta>(
        'finance.tax_filing_receipt.meta',
        { receiptId: legacyHrReceiptId },
        { actor: asUser(viewer), orgId },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    await expect(
      rt.query<TaxFilingReceiptMeta>(
        'finance.tax_filing_receipt.meta',
        { receiptId: legacyHrReceiptId },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Cross-creator legacy row: fails closed with 403 for both viewer and owner
    for (const actorId of [viewer, owner]) {
      await expect(
        rt.query<TaxFilingReceiptMeta>(
          'finance.tax_filing_receipt.meta',
          { receiptId: legacyCrossCreatorReceiptId },
          { actor: asUser(actorId), orgId },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    }

    // Deleted original legacy row fails closed with 409; mismatched MIME fails closed with 422
    await expect(
      rt.query<TaxFilingReceiptMeta>(
        'finance.tax_filing_receipt.meta',
        { receiptId: legacyDeletedReceiptId },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'FILE_ORIGINAL_DELETED', status: 409 });

    await expect(
      rt.query<TaxFilingReceiptMeta>(
        'finance.tax_filing_receipt.meta',
        { receiptId: legacyBadMimeReceiptId },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'INVALID', status: 422 });

    // List hides all four invalid legacy rows and keeps filingStatus at not_filed
    const poisonedList = await rt.query<TaxFilingReceiptListResult>(
      'finance.tax_filing_receipt.list',
      { period: '2026-11', returnKind: 'vat_01_gtgt' },
      { actor: asUser(viewer), orgId },
    );
    expect(poisonedList.receipts).toHaveLength(0);
    expect(poisonedList.filingStatus).toBe('not_filed');

    // 7. End-to-end RPC download: blocked for poisoned receipts, allowed for legitimate receipt
    const blobs = new Map<string, Uint8Array>([
      [hrSealedFile.storageKey, hrSealedPdf],
      [ownerPrivateUpload.storageKey, otherUserPdf],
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
              email: 'user@inv8257.test',
              name: null,
              aal: 'aal2',
              sessionId: randomUUID(),
              mfaAt: Math.floor(Date.now() / 1000),
            },
            orgSlug: slug,
          },
        },
      );

    const viewerHrRes = await callDownload(viewer, legacyHrReceiptId);
    expect(viewerHrRes.matched).toBe(true);
    expect(viewerHrRes.response?.status).toBe(404);
    expect(await viewerHrRes.response?.text()).not.toContain('HR-CONTRACT-SEALED');

    const ownerHrRes = await callDownload(owner, legacyHrReceiptId);
    expect(ownerHrRes.matched).toBe(true);
    expect(ownerHrRes.response?.status).toBe(403);
    expect(await ownerHrRes.response?.text()).not.toContain('HR-CONTRACT-SEALED');

    const viewerCrossCreatorRes = await callDownload(viewer, legacyCrossCreatorReceiptId);
    expect(viewerCrossCreatorRes.matched).toBe(true);
    expect(viewerCrossCreatorRes.response?.status).toBe(403);
    expect(await viewerCrossCreatorRes.response?.text()).not.toContain('OTHER-USER-PRIVATE');

    // Happy path: chief records own uploaded receipt using uppercase UUID fileId, viewer downloads verified PDF via RPC
    const validRec = await rt.execute<TaxFilingReceiptRecordResult>(
      'finance.tax_filing_receipt.record',
      {
        legalEntityId: entity,
        period: '2026-10',
        returnKind: 'vat_01_gtgt',
        fileId: chiefOwnReceipt.id.toUpperCase(),
        fileSha256: chiefOwnReceipt.sha256,
        fileName: 'tb01-2026-10.pdf',
        contentType: 'application/pdf',
        receiptNumber: 'TB01-2026-0010',
        submittedOn: '2026-11-15',
      },
      { actor: asUser(chief), orgId },
    );
    expect(validRec.fileId).toBe(chiefOwnReceipt.id);

    const viewerValidRes = await callDownload(viewer, validRec.receiptId);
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
