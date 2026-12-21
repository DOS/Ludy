// SPDX-License-Identifier: AGPL-3.0-only
// Product DB tests for 1-Page Owner Tax Confirmation Brief and Period Carry-Forward (#8732, #8817):
// - Payable math (VAT, CIT, PIT 3335, FCT 33382, total positive tax payable, household CIT exemption);
// - R2 confirm, auto-invalidation on late posting (new_entries_posted), period-scoped filing receipts
//   (filing_receipts_changed vs out-of-period receipt no-op), and briefSha256 binding (brief_changed);
// - Month-end open-item carry-forward snapshot on period lock with self-contained fixtures, cursor pagination,
//   resolve/unlock/relock, retry path, and non-blocking PERIOD_TOO_LARGE incomplete-snapshot recording.
// Security assertions (role/actor refusals, fresh MFA, append-only, deferred audit, carry-forward RBAC & isolation)
// live in apps/kernel/test/invariant/finance-owner-tax-brief.db.test.ts.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { DomainError, mintContextToken, Runtime, type CommandContext } from '@ludy/kernel-runtime';
import {
  financeCommands,
  financeQueries,
  snapshotPeriodCarryForward,
  type CarryForwardListResult,
  type CarryForwardResolveResult,
  type CarryForwardRetryResult,
  type OwnerTaxBriefConfirmResult,
  type OwnerTaxBriefPeriodResult,
} from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('owner tax confirmation brief and period carry-forward product flows (#8732, #8817)', () => {
  const dbName = `ludy_test_owner_tax_brief_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let orgId = '';
  let owner = '';
  let adminUser = '';
  let viewer = '';
  let entityA = '';
  let entityHousehold = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asFreshMfaUser = (userId: string) => ({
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

  const person = (name: string, displayName: string | null) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@owner-tax-brief.test`,
      name: displayName,
    });

  async function postEntry(
    entity: string,
    date: string,
    description: string,
    lines: readonly [string, string, string][],
    sourceType = 'finance.journal_voucher',
    sourceId = randomUUID(),
  ): Promise<string> {
    return admin(async (a) => {
      await a.query('BEGIN');
      try {
        const id = (
          await a.query<{ id: string }>(
            `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id)
             VALUES ($1, $2, $5, $6, $3, $4) RETURNING id`,
            [orgId, date, sourceId, entity, description, sourceType],
          )
        ).rows[0]?.id as string;
        let no = 1;
        for (const [account, debit, credit] of lines) {
          await a.query(
            `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [orgId, id, no++, account, debit, credit],
          );
        }
        await a.query('COMMIT');
        return id;
      } catch (err) {
        await a.query('ROLLBACK');
        throw err;
      }
    });
  }

  async function seedFilingReceipt(entity: string, period: string, submittedOn: string): Promise<string> {
    const fileId = randomUUID();
    const receiptId = randomUUID();
    const sha = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
    await admin(async (a) => {
      await a.query(
        `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, filename, content_type, size_bytes, source, created_by)
         VALUES ($1, $2, $3, $4, 'receipt.pdf', 'application/pdf', '128', 'upload', $5)`,
        [orgId, fileId, sha, `org/${orgId}/${sha}`, owner],
      );
      await a.query(
        `INSERT INTO ludy_finance.tax_filing_receipt (
          org_id, id, legal_entity_id, period, return_kind, file_id, file_sha256, file_name, content_type, submitted_on, recorded_by
        ) VALUES ($1, $2, $3, $4, 'vat_01_gtgt', $5, $6, 'receipt.pdf', 'application/pdf', $7, $8)`,
        [orgId, receiptId, entity, period, fileId, sha, submittedOn, owner],
      );
    });
    return receiptId;
  }

  beforeAll(async () => {
    const base = new URL(ADMIN as string);
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    const pw = `test_${randomUUID().replaceAll('-', '')}`;
    await setRolePasswords(adminUrl, { ludy_app: pw, ludy_worker: pw });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = pw;
    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });

    owner = await person('owner', 'Chủ Doanh Nghiệp');
    adminUser = await person('admin', 'Kế Toán Trưởng');
    viewer = await person('viewer', 'Người Xem');

    const org = await createOrg(rt, asUser(owner), 'Brief Co', randomUUID());
    orgId = org.orgId;

    await admin(async (a) => {
      await a.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'viewer')`,
        [orgId, adminUser, viewer],
      );
      entityA = (
        await a.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
          [orgId],
        )
      ).rows[0]?.id as string;
      entityHousehold = randomUUID();
      await a.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Hộ Kinh Doanh B', 'household', $3)`,
        [orgId, entityHousehold, owner],
      );
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  it('computes deterministic tax brief payable math and household CIT exemption', async () => {
    const period = '2026-03';
    await postEntry(entityA, '2026-03-10', 'Seed tax liabilities', [
      ['1121', '9000000', '0'],
      ['33311', '0', '5000000'],
      ['3335', '0', '1200000'],
      ['33382', '0', '800000'],
      ['3334', '0', '2000000'],
    ]);

    const brief = await rt.query<OwnerTaxBriefPeriodResult>(
      'finance.tax_brief.period',
      { period, legalEntityId: entityA },
      { actor: asUser(owner), orgId },
    );
    expect(brief.period).toBe(period);
    expect(brief.entityKind).toBe('company');
    expect(brief.vat.payable).toBe('5000000');
    expect(brief.pit.payable).toBe('1200000');
    expect(brief.fct.payable).toBe('800000');
    expect(brief.cit.householdExempt).toBe(false);
    expect(brief.cit.payable).toBe('2000000');
    expect(brief.totalTaxPayable).toBe('9000000');
    expect(brief.ledgerFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(brief.briefSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(brief.confirmationStatus).toBe('unconfirmed');
    expect(brief.invalidatedReason).toBeNull();
    expect(brief.latestConfirmation).toBeNull();

    const hhBrief = await rt.query<OwnerTaxBriefPeriodResult>(
      'finance.tax_brief.period',
      { period, legalEntityId: entityHousehold },
      { actor: asUser(owner), orgId },
    );
    expect(hhBrief.entityKind).toBe('household');
    expect(hhBrief.cit.householdExempt).toBe(true);
    expect(hhBrief.cit.payable).toBe('0');
  });

  it('confirms at R2, auto-invalidates on late posting, scopes receipts by period, and binds briefSha256 (#8817)', async () => {
    const period = '2026-02';
    await postEntry(entityA, '2026-02-10', 'Clean PIT accrual', [
      ['6421', '1200000', '0'],
      ['3335', '0', '1200000'],
    ]);
    const initial = await rt.query<OwnerTaxBriefPeriodResult>(
      'finance.tax_brief.period',
      { period, legalEntityId: entityA },
      { actor: asUser(owner), orgId },
    );
    expect(initial.risk.hardBlockers).toBe(0);
    expect(initial.risk.requiredRiskLevel).toBe('R2');

    // Owner confirms at R2 with both ledgerFingerprint and briefSha256
    const confirmed = await rt.execute<OwnerTaxBriefConfirmResult>(
      'finance.tax_brief.confirm',
      {
        period,
        legalEntityId: entityA,
        ledgerFingerprint: initial.ledgerFingerprint,
        briefSha256: initial.briefSha256,
      },
      { actor: asUser(owner), orgId },
    );
    expect(confirmed.riskLevel).toBe('R2');
    expect(confirmed.confirmationStatus).toBe('confirmed');
    expect(confirmed.ledgerFingerprint).toBe(initial.ledgerFingerprint);
    expect(confirmed.briefSha256).toBe(initial.briefSha256);

    const afterConfirm = await rt.query<OwnerTaxBriefPeriodResult>(
      'finance.tax_brief.period',
      { period, legalEntityId: entityA },
      { actor: asUser(viewer), orgId },
    );
    expect(afterConfirm.confirmationStatus).toBe('confirmed');
    expect(afterConfirm.invalidatedReason).toBeNull();
    expect(afterConfirm.latestConfirmation?.confirmedByName).toBe('Chủ Doanh Nghiệp');

    // Out-of-period receipt (June 2026) does NOT change February 2026 fingerprint or status (#8817)
    await seedFilingReceipt(entityA, '2026-06', '2026-07-10');
    const afterUnrelatedReceipt = await rt.query<OwnerTaxBriefPeriodResult>(
      'finance.tax_brief.period',
      { period, legalEntityId: entityA },
      { actor: asUser(owner), orgId },
    );
    expect(afterUnrelatedReceipt.ledgerFingerprint).toBe(initial.ledgerFingerprint);
    expect(afterUnrelatedReceipt.confirmationStatus).toBe('confirmed');

    // In-scope receipt (February 2026) invalidates with 'filing_receipts_changed', NOT 'new_entries_posted' (#8817)
    await seedFilingReceipt(entityA, '2026-02', '2026-03-15');
    const afterPeriodReceipt = await rt.query<OwnerTaxBriefPeriodResult>(
      'finance.tax_brief.period',
      { period, legalEntityId: entityA },
      { actor: asUser(owner), orgId },
    );
    expect(afterPeriodReceipt.ledgerFingerprint).not.toBe(initial.ledgerFingerprint);
    expect(afterPeriodReceipt.confirmationStatus).toBe('invalidated');
    expect(afterPeriodReceipt.invalidatedReason).toBe('filing_receipts_changed');

    // Late journal posting in the same period invalidates with 'new_entries_posted'
    await postEntry(entityA, '2026-02-25', 'Late PIT accrual', [
      ['6421', '500000', '0'],
      ['3335', '0', '500000'],
    ]);
    const afterLatePosting = await rt.query<OwnerTaxBriefPeriodResult>(
      'finance.tax_brief.period',
      { period, legalEntityId: entityA },
      { actor: asUser(owner), orgId },
    );
    expect(afterLatePosting.confirmationStatus).toBe('invalidated');
    expect(afterLatePosting.invalidatedReason).toBe('new_entries_posted');
    expect(afterLatePosting.pit.payable).toBe('1700000');

    // Non-ledger VAT payment mark (input_vat_check = not_deductible) changes briefSha256 without changing ledgerFingerprint (#8817)
    const vatMonth = '2026-05';
    const partyId = randomUUID();
    const purchaseDocId = randomUUID();
    const saleDocId = randomUUID();
    await admin(async (a) => {
      await a.query('BEGIN');
      try {
        await a.query(
          `INSERT INTO ludy_kernel.party (org_id, id, kind, name, tax_code)
           VALUES ($1, $2, 'organization', 'NCC Tiền Mặt', '0101234567')`,
          [orgId, partyId],
        );
        await a.query(
          `INSERT INTO ludy_finance.purchase_document (
            org_id, id, legal_entity_id, party_id, direction, invoice_series, invoice_number, invoice_date,
            currency, subtotal, vat_amount, total, payment_method, created_by
          ) VALUES
            ($1, $2, $3, $4, 'purchase', '1C26TAA', '0005001', '2026-05-10', 'VND', '9000000', '900000', '9900000', 'TM', $5),
            ($1, $6, $3, $4, 'sale', '1C26TBB', '0005002', '2026-05-11', 'VND', '20000000', '2000000', '22000000', 'CK', $5)`,
          [orgId, purchaseDocId, entityA, partyId, owner, saleDocId],
        );
        const purchaseEntryId = (
          await a.query<{ id: string }>(
            `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id)
             VALUES ($1, '2026-05-10', 'Cash purchase above threshold', 'finance.purchase_document', $2, $3) RETURNING id`,
            [orgId, purchaseDocId, entityA],
          )
        ).rows[0]?.id as string;
        await a.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit)
           VALUES
             ($1, $2, 1, '6421', '9000000', '0'),
             ($1, $2, 2, '1331', '900000', '0'),
             ($1, $2, 3, '1111', '0', '9900000')`,
          [orgId, purchaseEntryId],
        );
        const saleEntryId = (
          await a.query<{ id: string }>(
            `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id)
             VALUES ($1, '2026-05-11', 'Output VAT sale', 'finance.purchase_document', $2, $3) RETURNING id`,
            [orgId, saleDocId, entityA],
          )
        ).rows[0]?.id as string;
        await a.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit)
           VALUES
             ($1, $2, 1, '1121', '22000000', '0'),
             ($1, $2, 2, '5111', '0', '20000000'),
             ($1, $2, 3, '33311', '0', '2000000')`,
          [orgId, saleEntryId],
        );
        await a.query('COMMIT');
      } catch (err) {
        await a.query('ROLLBACK');
        throw err;
      }
    });

    const mayBefore = await rt.query<OwnerTaxBriefPeriodResult>(
      'finance.tax_brief.period',
      { period: vatMonth, legalEntityId: entityA },
      { actor: asUser(owner), orgId },
    );
    expect(mayBefore.vat.deductible).toBe('900000');
    expect(mayBefore.vat.payable).toBe('1100000');

    // Confirm May brief before marking not_deductible
    await rt.execute<OwnerTaxBriefConfirmResult>(
      'finance.tax_brief.confirm',
      {
        period: vatMonth,
        legalEntityId: entityA,
        ledgerFingerprint: mayBefore.ledgerFingerprint,
        briefSha256: mayBefore.briefSha256,
      },
      { actor: asFreshMfaUser(owner), orgId },
    );

    // Accountant marks cash purchase not_deductible (no journal entry written)
    await rt.execute(
      'finance.vat.payment_mark',
      { documentId: purchaseDocId, outcome: 'not_deductible', note: 'Trả tiền mặt' },
      { actor: asUser(owner), orgId },
    );

    const mayAfter = await rt.query<OwnerTaxBriefPeriodResult>(
      'finance.tax_brief.period',
      { period: vatMonth, legalEntityId: entityA },
      { actor: asUser(owner), orgId },
    );
    expect(mayAfter.ledgerFingerprint).toBe(mayBefore.ledgerFingerprint);
    expect(mayAfter.briefSha256).not.toBe(mayBefore.briefSha256);
    expect(mayAfter.vat.deductible).toBe('0');
    expect(mayAfter.vat.payable).toBe('2000000');
    expect(mayAfter.confirmationStatus).toBe('invalidated');
    expect(mayAfter.invalidatedReason).toBe('brief_changed');

    // Confirming with the old briefSha256 fails with 409 TAX_BRIEF_STALE even though ledgerFingerprint is unchanged
    await expect(
      rt.execute(
        'finance.tax_brief.confirm',
        {
          period: vatMonth,
          legalEntityId: entityA,
          ledgerFingerprint: mayBefore.ledgerFingerprint,
          briefSha256: mayBefore.briefSha256,
        },
        { actor: asFreshMfaUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'TAX_BRIEF_STALE', status: 409 });

    // Confirming with the updated briefSha256 succeeds
    const mayReconfirmed = await rt.execute<OwnerTaxBriefConfirmResult>(
      'finance.tax_brief.confirm',
      {
        period: vatMonth,
        legalEntityId: entityA,
        ledgerFingerprint: mayAfter.ledgerFingerprint,
        briefSha256: mayAfter.briefSha256,
      },
      { actor: asFreshMfaUser(owner), orgId },
    );
    expect(mayReconfirmed.confirmationStatus).toBe('confirmed');
  });

  it('snapshots self-contained open items on period lock, paginates with cursor, unlocks/relocks, and retries incomplete snapshots (#8817)', async () => {
    // Use an isolated month (2026-06 -> 2026-07) with its own negative-cash fixture so running this test alone
    // exercises the exact same state as the full suite (#8817).
    const lockMonth = '2026-06';
    const nextMonth = '2026-07';

    await postEntry(entityA, '2026-06-15', 'Isolated negative cash disbursement', [
      ['6421', '10000000', '0'],
      ['1111', '0', '10000000'],
    ]);

    const bankLineId1 = randomUUID();
    const bankLineId2 = randomUUID();
    await admin((a) =>
      a.query(
        `INSERT INTO ludy_finance.bank_line (org_id, id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, dedupe_key)
         VALUES
           ($1, $2, $3, '1121', $4, 1, '2026-06-20', 'Unbooked transfer 1', '2500000', $5),
           ($1, $6, $3, '1121', $4, 2, '2026-06-21', 'Unbooked transfer 2', '1500000', $7)`,
        [orgId, bankLineId1, entityA, randomUUID(), `dedup-${bankLineId1}`, bankLineId2, `dedup-${bankLineId2}`],
      ),
    );

    await rt.execute('finance.period.lock', { month: lockMonth, legalEntityId: entityA }, { actor: asUser(owner), orgId });

    const fullList = await rt.query<CarryForwardListResult>(
      'finance.carry_forward.list',
      { toMonth: nextMonth, legalEntityId: entityA },
      { actor: asUser(viewer), orgId },
    );
    expect(fullList.counts.open).toBeGreaterThanOrEqual(3);
    expect(fullList.truncated).toBe(false);
    expect(fullList.nextCursor).toBeNull();
    expect(fullList.items.some((i) => i.itemKind === 'unresolved_finding')).toBe(true);
    const bankItem = fullList.items.find((i) => i.itemKind === 'unlinked_bank_line' && i.sourceRef === bankLineId1);
    expect(bankItem).toBeDefined();
    expect(bankItem?.fromMonth).toBe(lockMonth);
    expect(bankItem?.toMonth).toBe(nextMonth);
    expect(bankItem?.status).toBe('open');

    // Cursor pagination returns continuation when rows exceed page limit (#8817)
    const page1 = await rt.query<CarryForwardListResult>(
      'finance.carry_forward.list',
      { toMonth: nextMonth, legalEntityId: entityA, limit: 2 },
      { actor: asUser(owner), orgId },
    );
    expect(page1.items).toHaveLength(2);
    expect(page1.truncated).toBe(true);
    expect(page1.nextCursor).toBe(page1.items[1]?.id);

    const page2 = await rt.query<CarryForwardListResult>(
      'finance.carry_forward.list',
      { toMonth: nextMonth, legalEntityId: entityA, limit: 2, after: page1.nextCursor! },
      { actor: asUser(owner), orgId },
    );
    expect(page2.items.length).toBeGreaterThanOrEqual(1);
    expect(page2.items.some((i) => i.id === page1.items[0]?.id || i.id === page1.items[1]?.id)).toBe(false);

    // Unknown cursor returns 404 CARRY_FORWARD_CURSOR_NOT_FOUND
    await expect(
      rt.query(
        'finance.carry_forward.list',
        { toMonth: nextMonth, legalEntityId: entityA, after: randomUUID() },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'CARRY_FORWARD_CURSOR_NOT_FOUND', status: 404 });

    // Admin resolves one bank item; resolving again returns 409 CARRY_FORWARD_ALREADY_CLOSED
    const resolved = await rt.execute<CarryForwardResolveResult>(
      'finance.carry_forward.resolve',
      { id: bankItem!.id, legalEntityId: entityA, status: 'resolved' },
      { actor: asUser(adminUser), orgId },
    );
    expect(resolved.status).toBe('resolved');

    await expect(
      rt.execute(
        'finance.carry_forward.resolve',
        { id: bankItem!.id, legalEntityId: entityA, status: 'dismissed' },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'CARRY_FORWARD_ALREADY_CLOSED', status: 409 });

    // Unlock dismisses open rows while preserving resolved row; relock re-opens unresolved items idempotently
    await rt.execute(
      'finance.period.unlock',
      { month: lockMonth, legalEntityId: entityA, reason: 'Reopen to fix cash voucher' },
      { actor: asFreshMfaUser(owner), orgId },
    );

    const afterUnlock = await rt.query<CarryForwardListResult>(
      'finance.carry_forward.list',
      { toMonth: nextMonth, legalEntityId: entityA },
      { actor: asUser(owner), orgId },
    );
    expect(afterUnlock.counts.open).toBe(0);
    expect(afterUnlock.counts.resolved).toBe(1);
    expect(afterUnlock.counts.dismissed).toBeGreaterThanOrEqual(2);

    await rt.execute('finance.period.lock', { month: lockMonth, legalEntityId: entityA }, { actor: asUser(owner), orgId });

    const afterRelock = await rt.query<CarryForwardListResult>(
      'finance.carry_forward.list',
      { toMonth: nextMonth, legalEntityId: entityA },
      { actor: asUser(owner), orgId },
    );
    expect(afterRelock.counts.resolved).toBe(1);
    expect(afterRelock.counts.open).toBeGreaterThanOrEqual(2);

    // PERIOD_TOO_LARGE during snapshot records an explicit incomplete item instead of rolling back period lock (#8817)
    const token = mintContextToken(
      process.env.LUDY_CONTEXT_TOKEN_KEY ?? process.env.CROVE_CONTEXT_TOKEN_KEY ?? '',
      { userId: owner, orgId, sessionId: null, aal: 'aal1', mfaAt: null },
    );
    const tooLargeResult = await db.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.enter_user_context(${orgId}::uuid, ${token}::text)`.execute(trx);
      const ctx = { trx, orgId, actor: asUser(owner) } as unknown as CommandContext;
      return snapshotPeriodCarryForward(ctx, entityA, lockMonth, {
        auditPeriod: async () => {
          throw new DomainError('PERIOD_TOO_LARGE', 422, 'too large');
        },
      });
    });
    expect(tooLargeResult.incomplete).toBe(true);
    expect(tooLargeResult.incompleteStages).toContain('tax_risk_audit');
    expect(tooLargeResult.count).toBeGreaterThanOrEqual(1);

    const withIncomplete = await rt.query<CarryForwardListResult>(
      'finance.carry_forward.list',
      { toMonth: nextMonth, legalEntityId: entityA, status: 'open' },
      { actor: asUser(owner), orgId },
    );
    const incompleteRow = withIncomplete.items.find(
      (i) => i.sourceRef === `snapshot_incomplete:tax_risk_audit:${lockMonth}`,
    );
    expect(incompleteRow).toBeDefined();
    expect(incompleteRow?.summaryCode).toBe('carry_forward_snapshot_incomplete');
    expect(incompleteRow?.metadata.incomplete).toBe(true);
    expect(incompleteRow?.metadata.retryable).toBe(true);

    // Retry path re-runs snapshot cleanly and dismisses the incomplete marker (#8817)
    const retryResult = await rt.execute<CarryForwardRetryResult>(
      'finance.carry_forward.retry',
      { fromMonth: lockMonth, legalEntityId: entityA },
      { actor: asUser(adminUser), orgId },
    );
    expect(retryResult.incomplete).toBe(false);
    expect(retryResult.incompleteStages).toEqual([]);
    expect(retryResult.snapshotted).toBeGreaterThanOrEqual(2);

    const afterRetry = await rt.query<CarryForwardListResult>(
      'finance.carry_forward.list',
      { toMonth: nextMonth, legalEntityId: entityA, status: 'open' },
      { actor: asUser(owner), orgId },
    );
    expect(afterRetry.items.some((i) => i.sourceRef === `snapshot_incomplete:tax_risk_audit:${lockMonth}`)).toBe(false);

    const dismissedAfterRetry = await rt.query<CarryForwardListResult>(
      'finance.carry_forward.list',
      { toMonth: nextMonth, legalEntityId: entityA, status: 'dismissed' },
      { actor: asUser(owner), orgId },
    );
    expect(
      dismissedAfterRetry.items.some(
        (i) => i.sourceRef === `snapshot_incomplete:tax_risk_audit:${lockMonth}` && i.metadata.resolvedByRetry === true,
      ),
    ).toBe(true);
  });
});
