// SPDX-License-Identifier: AGPL-3.0-only
// DB tests for Wave 64b (#7930; Refs #7891): ludy_finance.tax_filing_receipt
// - finance.tax_filing_receipt.record (R1, owner/admin or finance.vat.file, user-only, SHA-256 + MIME check)
// - finance.tax_filing_receipt.list (3-state filing lifecycle + amendment chain + tenant isolation)
// - finance.tax_filing_receipt.meta + readVerifiedTaxFilingReceipt (SHA-256 + magic-byte verification)
// Security refusal invariants live in apps/kernel/test/invariant/finance-tax-filing-receipt-file-gate.db.test.ts (#8257).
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
});
