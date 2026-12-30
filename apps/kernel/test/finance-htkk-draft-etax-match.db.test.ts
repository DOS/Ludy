// SPDX-License-Identifier: AGPL-3.0-only
// DB tests for Wave 39-4b (#13900):
// - finance.tax_filing_receipt.match_preview (tenant & legal-entity isolation, duplicate detection ignoring non-upload sources)
// - finance.tax.entity_taxpayer (tenant & legal-entity isolation)
// - #8257 invariant: TAX_FILING_RECEIPT_ALLOWED_FILE_SOURCES remains strictly ['upload']
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import type { EtaxReceiptMatchPreviewOut } from '@ludy/kernel-contract';
import {
  TAX_FILING_RECEIPT_ALLOWED_FILE_SOURCES,
  financeCommands,
  financeQueries,
  type EntityTaxpayerInfo,
} from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function sha256Of(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

suite('finance HTKK draft & eTax match preview DB (#13900)', () => {
  const dbName = `ludy_test_htkk_etax_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      email: `${name}-${randomUUID().slice(0, 8)}@htkk-etax.test`,
      name: null,
    });

  async function setupOrg(taxCode: string) {
    const owner = await identity('owner');
    const created = await createOrg(rt, asUser(owner), `Công ty HTKK ${randomUUID().slice(0, 6)}`);
    const { orgId } = created;
    await rt.execute('kernel.org.set_tax_code', { taxCode }, { actor: asUser(owner), orgId });
    const entity = await admin(async (c) => {
      const r = await c.query<{ id: string }>(
        'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
        [orgId],
      );
      return r.rows[0]?.id as string;
    });
    return { orgId, owner, entity };
  }

  beforeAll(async () => {
    const base = new URL(ADMIN!);
    const rootClient = new pg.Client({ connectionString: ADMIN! });
    await rootClient.connect();
    try {
      await rootClient.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await rootClient.end();
    }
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
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const rootClient = new pg.Client({ connectionString: ADMIN });
    await rootClient.connect();
    try {
      await rootClient.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await rootClient.end();
    }
  }, 30_000);

  it('preserves #8257 upload-only source invariant and isolates duplicate detection by org/entity', async () => {
    expect(TAX_FILING_RECEIPT_ALLOWED_FILE_SOURCES).toEqual(['upload']);

    const orgA = await setupOrg('0312345678');
    const orgB = await setupOrg('0398765432');

    // Seed an uploaded receipt in orgA
    const pdfBytes = new TextEncoder().encode('%PDF-1.4\nreceipt-a\n');
    const pdfSha = sha256Of(pdfBytes);
    const fileId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.file (
           org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes,
           source, created_by, upload_entity_id, original_deleted_at
         )
         VALUES ($1, $2, $3, $4, $5, 'tb01.pdf', 'application/pdf', $6, 'upload', $7, $8, NULL)`,
        [
          orgA.orgId,
          fileId,
          pdfSha,
          `org/${orgA.orgId}/${pdfSha}`,
          `content:${pdfSha}`,
          pdfBytes.byteLength,
          orgA.owner,
          orgA.entity,
        ],
      );
    });

    await rt.execute(
      'finance.tax_filing_receipt.record',
      {
        legalEntityId: orgA.entity,
        period: '2026-09',
        returnKind: 'vat_01_gtgt',
        fileId,
        fileSha256: pdfSha,
        fileName: 'tb01.pdf',
        contentType: 'application/pdf',
        receiptNumber: 'TB-2026-DUP1',
        submittedOn: '2026-10-15',
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );

    // Seed a legacy non-upload ('email') receipt row directly via admin to verify match_preview ignores non-upload files (#8257).
    const emailFileId = randomUUID();
    const emailBytes = new TextEncoder().encode('%PDF-1.4\nemail-receipt\n');
    const emailSha = sha256Of(emailBytes);
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.file (
           org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes,
           source, created_by, upload_entity_id, original_deleted_at
         )
         VALUES ($1, $2, $3, $4, $5, 'email-tb01.pdf', 'application/pdf', $6, 'email', $7, $8, NULL)`,
        [
          orgA.orgId,
          emailFileId,
          emailSha,
          `org/${orgA.orgId}/${emailSha}`,
          `content:${emailSha}`,
          emailBytes.byteLength,
          orgA.owner,
          orgA.entity,
        ],
      );
      await c.query(
        `INSERT INTO ludy_finance.tax_filing_receipt (
           org_id, legal_entity_id, period, return_kind, file_id, file_sha256, file_name,
           content_type, receipt_number, submitted_on, recorded_by
         )
         VALUES ($1, $2, '2026-09', 'vat_01_gtgt', $3, $4, 'email-tb01.pdf', 'application/pdf', 'TB-2026-EMAIL', '2026-10-15', $5)`,
        [orgA.orgId, orgA.entity, emailFileId, emailSha, orgA.owner],
      );
    });

    const emailNotice = `
      Thông báo chấp nhận hồ sơ khai thuế TB01/AC
      Số thông báo: TB-2026-EMAIL
      MST: 0312345678
      Kỳ tính thuế: 09/2026
      Tờ khai 01/GTGT`;
    const emailCheck = await rt.query<EtaxReceiptMatchPreviewOut>(
      'finance.tax_filing_receipt.match_preview',
      {
        legalEntityId: orgA.entity,
        rawText: emailNotice,
        expectedPeriod: '2026-09',
        expectedReturnKind: 'vat_01_gtgt',
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(emailCheck.checks.duplicate).toBe('none');
    expect(emailCheck.existingReceiptIds).toHaveLength(0);

    const gntNotice = `
      Thông báo chấp nhận hồ sơ khai thuế TB01/AC
      Số thông báo: TB-2026-DUP1
      MST: 0312345678
      Kỳ tính thuế: 09/2026
      Tờ khai 01/GTGT`;

    const dupInA = await rt.query<EtaxReceiptMatchPreviewOut>(
      'finance.tax_filing_receipt.match_preview',
      {
        legalEntityId: orgA.entity,
        rawText: gntNotice,
        expectedPeriod: '2026-09',
        expectedReturnKind: 'vat_01_gtgt',
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(dupInA.matchStatus).toBe('duplicate');
    expect(dupInA.manualUploadRequired).toBe(true);
    expect(dupInA.allowedFileSources).toEqual(['upload']);
    expect(dupInA.existingReceiptIds).toHaveLength(1);

    // OrgB MUST NOT see orgA's receipt number as duplicate, and sees taxCode mismatch
    const checkInB = await rt.query<EtaxReceiptMatchPreviewOut>(
      'finance.tax_filing_receipt.match_preview',
      {
        legalEntityId: orgB.entity,
        rawText: gntNotice,
        expectedPeriod: '2026-09',
        expectedReturnKind: 'vat_01_gtgt',
      },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    expect(checkInB.existingReceiptIds).toHaveLength(0);
    expect(checkInB.checks.duplicate).toBe('none');
    expect(checkInB.checks.taxCode).toBe('mismatch');

    // Cross-org entity ID must be rejected
    await expect(
      rt.query(
        'finance.tax_filing_receipt.match_preview',
        { legalEntityId: orgA.entity, rawText: gntNotice },
        { actor: asUser(orgB.owner), orgId: orgB.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Taxpayer query enforces entity/org isolation
    const tpA = await rt.query<EntityTaxpayerInfo>(
      'finance.tax.entity_taxpayer',
      { legalEntityId: orgA.entity },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(tpA.taxCode).toBe('0312345678');

    await expect(
      rt.query(
        'finance.tax.entity_taxpayer',
        { legalEntityId: orgA.entity },
        { actor: asUser(orgB.owner), orgId: orgB.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Non-default legal entity without its own tax_code MUST NOT inherit the org's tax_code or address.
    const secondaryEntity = await admin(async (c) => {
      const r = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, tax_code, is_default, created_by)
         VALUES ($1, 'Công ty Phụ Chưa Có MST', 'company', NULL, FALSE, $2)
         RETURNING id`,
        [orgA.orgId, orgA.owner],
      );
      return r.rows[0]!.id;
    });
    const tpSecondary = await rt.query<EntityTaxpayerInfo>(
      'finance.tax.entity_taxpayer',
      { legalEntityId: secondaryEntity },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(tpSecondary.taxCode).toBeNull();
    expect(tpSecondary.address).toBeNull();
  });

  it('excludes finance.opening_balance 3334 debits from finance.tax.cit_provisional_paid', async () => {
    const org = await setupOrg('0312345679');
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        const openingEntryId = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, source_type, source_id, description)
           VALUES ($1, $2, $3, '2026-01-01', 'finance.opening_balance', $4, 'Số dư đầu kỳ')`,
          [org.orgId, openingEntryId, org.entity, randomUUID()],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, legal_entity_id, line_no, account_code, debit, credit)
           VALUES
             ($1, $2, $3, 1, '3334', 99000000, 0),
             ($1, $2, $3, 2, '1121', 0, 99000000)`,
          [org.orgId, openingEntryId, org.entity],
        );

        const paidEntryId = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, source_type, source_id, description)
           VALUES ($1, $2, $3, '2027-01-20', 'finance.journal_voucher', $4, 'Tạm nộp thuế TNDN năm 2026')`,
          [org.orgId, paidEntryId, org.entity, randomUUID()],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, legal_entity_id, line_no, account_code, debit, credit)
           VALUES
             ($1, $2, $3, 1, '3334', 45000000, 0),
             ($1, $2, $3, 2, '1121', 0, 45000000)`,
          [org.orgId, paidEntryId, org.entity],
        );

        const febEntryId = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, source_type, source_id, description)
           VALUES ($1, $2, $3, '2027-02-15', 'finance.journal_voucher', $4, 'Nộp thuế TNDN năm 2026')`,
          [org.orgId, febEntryId, org.entity, randomUUID()],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, legal_entity_id, line_no, account_code, debit, credit)
           VALUES
             ($1, $2, $3, 1, '3334', 15000000, 0),
             ($1, $2, $3, 2, '1121', 0, 15000000)`,
          [org.orgId, febEntryId, org.entity],
        );

        const unattribEntryId = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, source_type, source_id, description)
           VALUES ($1, $2, $3, '2027-01-25', 'finance.journal_voucher', $4, 'Nộp thuế TNDN')`,
          [org.orgId, unattribEntryId, org.entity, randomUUID()],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, legal_entity_id, line_no, account_code, debit, credit)
           VALUES
             ($1, $2, $3, 1, '3334', 5000000, 0),
             ($1, $2, $3, 2, '1121', 0, 5000000)`,
          [org.orgId, unattribEntryId, org.entity],
        );

        // Unattributed early-year (2026-03-10) payment could be 2025 settlement: excluded and warned.
        const earlyUnattribId = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, source_type, source_id, description)
           VALUES ($1, $2, $3, '2026-03-10', 'finance.journal_voucher', $4, 'Nộp thuế TNDN')`,
          [org.orgId, earlyUnattribId, org.entity, randomUUID()],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, legal_entity_id, line_no, account_code, debit, credit)
           VALUES
             ($1, $2, $3, 1, '3334', 12000000, 0),
             ($1, $2, $3, 2, '1121', 0, 12000000)`,
          [org.orgId, earlyUnattribId, org.entity],
        );

        // Accrual reduction Dr 3334 / Cr 821 is NOT a cash/bank payment and MUST be excluded.
        const accrualReductionId = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, source_type, source_id, description)
           VALUES ($1, $2, $3, '2026-12-31', 'finance.journal_voucher', $4, 'Điều chỉnh giảm thuế TNDN năm 2026')`,
          [org.orgId, accrualReductionId, org.entity, randomUUID()],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, legal_entity_id, line_no, account_code, debit, credit)
           VALUES
             ($1, $2, $3, 1, '3334', 20000000, 0),
             ($1, $2, $3, 2, '821', 0, 20000000)`,
          [org.orgId, accrualReductionId, org.entity],
        );
        await c.query('SET CONSTRAINTS ALL IMMEDIATE');
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    const out = await rt.query<{
      legalEntityId: string;
      year: number;
      paidByJan30: string;
      paidByFilingDeadline: string;
      unattributedPostYearEndCount: number;
    }>(
      'finance.tax.cit_provisional_paid',
      { legalEntityId: org.entity, year: 2026 },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(out.paidByJan30).toBe('45000000');
    expect(out.paidByFilingDeadline).toBe('60000000');
    expect(out.unattributedPostYearEndCount).toBe(2);
  });
});
