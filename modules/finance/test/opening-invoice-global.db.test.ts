// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Global pack parity on Opening Invoice Breakdown,
// Carry-over, Draft Source, and ludy_finance.opening_invoice_check() (#12512, Refs #6898):
// - Global regimes (us_gaap, uk_gaap, ifrs_sme) accept 1100% (AR debit) and 2000% (AP credit)
//   with decimal book-currency amounts (USD/GBP/EUR) via decimal.js + minorUnits(bookCurrency).
// - Rejects wrong-side lines (1100 credit, 2000 debit), non-AR/AP accounts (3000), cross-regime
//   accounts (131/331 on Global, 1100/2000 on Vietnam), excessive decimal precision (AMOUNT_SCALE),
//   and over-cap totals (OPENING_INVOICE_EXCEEDS_LINE with currency-aware unit, never hardcoded "dong" for USD).
// - Carries over decimal USD opening invoices after reversing and re-posting the opening entry.
// - Preserves 100% Vietnam TT133 + VND behavior and strict cross-org / viewer RLS isolation.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  OpeningInvoiceCarryOverPreviewResult,
  OpeningInvoiceCarryOverResult,
  OpeningInvoiceDraftSource,
  OpeningInvoiceListResult,
  OpeningInvoiceReplaceResult,
} from '@ludy/kernel-contract';
import { DomainError, Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeManifest, financeQueries } from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

interface OrgCtx {
  orgId: string;
  owner: string;
  viewer: string;
  entity: string;
}

interface SeedLine {
  account: string;
  debit?: string;
  credit?: string;
  partyId?: string | null;
}

suite('Opening Invoice Breakdown Global pack parity (#12512)', () => {
  const dbName = `ludy_test_opening_inv_global_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle | undefined;
  let appPool: PoolHandle | undefined;
  let appDb: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function adminQuery<T = Record<string, unknown>>(text: string, values: unknown[] = []): Promise<T[]> {
    if (!adminPool) throw new Error('adminPool not initialized');
    const result = await adminPool.query(text, values);
    return result.rows as T[];
  }

  async function asTenant<T>(
    orgId: string,
    userId: string,
    fn: (query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>) => Promise<T>,
  ): Promise<T> {
    if (!appPool) throw new Error('appPool not initialized');
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.org_id', $1, true)`, [orgId]);
      await client.query(`SELECT set_config('app.user_id', $1, true)`, [userId]);
      await client.query(`SELECT set_config('app.actor_type', 'user', true)`);
      await client.query(`SELECT set_config('app.le_scope', '*', true)`);
      await client.query('SET LOCAL ROLE ludy_tenant');
      const result = await fn((sql, params) => client.query(sql, params));
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  const identity = (name: string) =>
    upsertIdentity(appDb, {
      issuer: 'opening-inv-global-test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@opening-inv-global.test`,
      name: null,
    });

  async function makeOrg(
    label: string,
    locale?: { countryCode: string; localizationPack: 'vn' | 'global'; baseCurrency: string },
    regime?: 'us_gaap' | 'uk_gaap' | 'ifrs_sme',
  ): Promise<OrgCtx> {
    const owner = await identity(`owner-${label}`);
    const { orgId } = await createOrg(rt, asUser(owner), `Opening Invoice ${label}`, randomUUID(), 'team', locale);
    const viewer = await identity(`viewer-${label}`);
    await adminQuery(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'viewer')",
      [orgId, viewer],
    );
    const entities = await adminQuery<{ id: string }>(
      'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1::uuid AND is_default',
      [orgId],
    );
    const entity = entities[0]?.id;
    if (!entity) throw new Error('default legal entity missing');

    if (regime) {
      await rt.execute(
        'finance.books.configure_global',
        { legalEntityId: entity, regime, fiscalYearEndMonth: 12 },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      );
    }
    return { orgId, owner, viewer, entity };
  }

  async function seedParty(org: OrgCtx, name: string): Promise<string> {
    const id = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name)
       VALUES ($1::uuid, $2::uuid, 'organization', $3)`,
      [org.orgId, id, name],
    );
    return id;
  }

  async function seedOpeningEntry(
    org: OrgCtx,
    date: string,
    lines: readonly SeedLine[],
    opts?: { sourceType?: string; reversesEntryId?: string | null },
  ): Promise<string> {
    if (!adminPool) throw new Error('adminPool not initialized');
    const entryId = randomUUID();
    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO ludy_finance.journal_entry
           (org_id, id, entry_date, description, source_type, source_id, legal_entity_id, reverses_entry_id)
         VALUES ($1::uuid, $2::uuid, $3::date, 'opening balance global test', $4, $5::uuid, $6::uuid, $7::uuid)`,
        [
          org.orgId,
          entryId,
          date,
          opts?.sourceType ?? 'finance.opening_balance',
          randomUUID(),
          org.entity,
          opts?.reversesEntryId ?? null,
        ],
      );
      let lineNo = 1;
      for (const line of lines) {
        await client.query(
          `INSERT INTO ludy_finance.journal_line
             (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7::uuid, $8::uuid)`,
          [
            org.orgId,
            entryId,
            lineNo,
            line.account,
            line.debit ?? '0',
            line.credit ?? '0',
            line.partyId ?? null,
            org.entity,
          ],
        );
        lineNo += 1;
      }
      await client.query('COMMIT');
      return entryId;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async function expectDomainError(promise: Promise<unknown>, expectedCode: string): Promise<DomainError> {
    try {
      await promise;
      throw new Error(`Expected DomainError(${expectedCode}) but succeeded`);
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      const de = error as DomainError;
      expect(de.code).toBe(expectedCode);
      return de;
    }
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'openinv-app-pw', ludy_worker: 'openinv-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'openinv-app-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    appDb = createDb(appPool);

    rt = new Runtime(appDb, { manifests: [kernelManifest.tables, financeManifest.tables] })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: financeCommands, queries: financeQueries });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1 });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('supports US GAAP 1100/2000 decimal USD breakdown, draft source, carryover, trigger rules, and RLS isolation', async () => {
    const usOrg = await makeOrg(
      'US-GAAP',
      { countryCode: 'US', localizationPack: 'global', baseCurrency: 'USD' },
      'us_gaap',
    );
    const otherOrg = await makeOrg(
      'Other-US',
      { countryCode: 'US', localizationPack: 'global', baseCurrency: 'USD' },
      'us_gaap',
    );

    const custA = await seedParty(usOrg, 'Acme Customer LLC');
    const custAdv = await seedParty(usOrg, 'Advance Customer Inc');
    const vendorA = await seedParty(usOrg, 'Global Supplier Corp');
    const vendorAdv = await seedParty(usOrg, 'Prepaid Vendor Ltd');

    // Balanced opening entry:
    // Debits:  1100 custA 1250.50 + 2000 vendorAdv 150.00 + 1010 1000.00 = 2400.50
    // Credits: 2000 vendorA 840.25 + 1100 custAdv 200.00 + 3000 1360.25 = 2400.50
    // Line numbers: 1=1100 DR (AR), 2=2000 CR (AP), 3=1100 CR (advance), 4=2000 DR (prepaid), 5=1010 DR, 6=3000 CR (with party).
    const openingId = await seedOpeningEntry(usOrg, '2025-12-31', [
      { account: '1100', debit: '1250.50', partyId: custA },
      { account: '2000', credit: '840.25', partyId: vendorA },
      { account: '1100', credit: '200.00', partyId: custAdv },
      { account: '2000', debit: '150.00', partyId: vendorAdv },
      { account: '1010', debit: '1000.00' },
      { account: '3000', credit: '1360.25', partyId: custA },
    ]);

    // 1. finance.opening_invoice.list returns ONLY 1100 DR and 2000 CR lines.
    const listed = await rt.query<OpeningInvoiceListResult>(
      'finance.opening_invoice.list',
      { legalEntityId: usOrg.entity },
      { actor: asUser(usOrg.owner), orgId: usOrg.orgId },
    );
    expect(listed.openingEntry).toEqual({ id: openingId, entryDate: '2025-12-31' });
    expect(listed.lines).toHaveLength(2);
    expect(listed.lines.map((l) => ({ code: l.accountCode, side: l.side, amount: l.amount }))).toEqual([
      { code: '1100', side: 'receivable', amount: '1250.5' },
      { code: '2000', side: 'payable', amount: '840.25' },
    ]);

    // 2. finance.opening_invoice.replace accepts decimal USD invoices on 1100 and 2000.
    const arReplaced = (await rt.execute(
      'finance.opening_invoice.replace',
      {
        legalEntityId: usOrg.entity,
        partyId: custA,
        accountCode: '1100',
        invoices: [
          { invoiceNumber: 'INV-US-01', issueDate: '2025-11-10', dueDate: '2025-12-10', amount: '500.25' },
          { invoiceNumber: 'INV-US-02', issueDate: '2025-12-01', dueDate: null, amount: '750.25' },
        ],
      },
      { actor: asUser(usOrg.owner), orgId: usOrg.orgId, idempotencyKey: randomUUID() },
    )) as OpeningInvoiceReplaceResult;
    expect(arReplaced.count).toBe(2);
    expect(arReplaced.invoicedAmount).toBe('1250.5');
    expect(arReplaced.remainingAmount).toBe('0');

    const apReplaced = (await rt.execute(
      'finance.opening_invoice.replace',
      {
        legalEntityId: usOrg.entity,
        partyId: vendorA,
        accountCode: '2000',
        invoices: [
          { invoiceNumber: 'BILL-US-01', issueDate: '2025-11-20', dueDate: '2025-12-20', amount: '400.10' },
          { invoiceNumber: 'BILL-US-02', issueDate: '2025-12-15', dueDate: '2026-01-15', amount: '440.15' },
        ],
      },
      { actor: asUser(usOrg.owner), orgId: usOrg.orgId, idempotencyKey: randomUUID() },
    )) as OpeningInvoiceReplaceResult;
    expect(apReplaced.count).toBe(2);
    expect(apReplaced.invoicedAmount).toBe('840.25');
    expect(apReplaced.remainingAmount).toBe('0');

    // 3. Rejects 3-decimal USD amount (AMOUNT_SCALE), exceeds-line with USD (never "dong"), and VN 131/331.
    await expectDomainError(
      rt.execute(
        'finance.opening_invoice.replace',
        {
          legalEntityId: usOrg.entity,
          partyId: custA,
          accountCode: '1100',
          invoices: [{ invoiceNumber: 'INV-SCALE', issueDate: '2025-12-01', dueDate: null, amount: '100.125' }],
        },
        { actor: asUser(usOrg.owner), orgId: usOrg.orgId, idempotencyKey: randomUUID() },
      ),
      'AMOUNT_SCALE',
    );

    const exceedsErr = await expectDomainError(
      rt.execute(
        'finance.opening_invoice.replace',
        {
          legalEntityId: usOrg.entity,
          partyId: custA,
          accountCode: '1100',
          invoices: [{ invoiceNumber: 'INV-OVER', issueDate: '2025-12-01', dueDate: null, amount: '1250.51' }],
        },
        { actor: asUser(usOrg.owner), orgId: usOrg.orgId, idempotencyKey: randomUUID() },
      ),
      'OPENING_INVOICE_EXCEEDS_LINE',
    );
    expect(exceedsErr.message).toContain('USD');
    expect(exceedsErr.message).not.toContain('đồng');

    const crossRegimeErr = await expectDomainError(
      rt.execute(
        'finance.opening_invoice.replace',
        {
          legalEntityId: usOrg.entity,
          partyId: custA,
          accountCode: '131',
          invoices: [{ invoiceNumber: 'INV-VN', issueDate: '2025-12-01', dueDate: null, amount: '10' }],
        },
        { actor: asUser(usOrg.owner), orgId: usOrg.orgId, idempotencyKey: randomUUID() },
      ),
      'OPENING_INVOICE_NO_OPENING_LINE',
    );
    expect(crossRegimeErr.message).toContain('1100');
    expect(crossRegimeErr.message).toContain('2000');

    // 4. finance.opening_invoice.draft_source accepts 1100 and 2000 and refuses 131/331 and wrong-side lines.
    const draftSource = await rt.query<OpeningInvoiceDraftSource>(
      'finance.opening_invoice.draft_source',
      { legalEntityId: usOrg.entity, partyId: custA, accountCode: '1100' },
      { actor: asUser(usOrg.owner), orgId: usOrg.orgId },
    );
    expect(draftSource.accountCode).toBe('1100');
    expect(draftSource.lineAmount).toBe('1250.5');

    await expectDomainError(
      rt.query(
        'finance.opening_invoice.draft_source',
        { legalEntityId: usOrg.entity, partyId: custA, accountCode: '131' },
        { actor: asUser(usOrg.owner), orgId: usOrg.orgId },
      ),
      'OPENING_INVOICE_NO_OPENING_LINE',
    );
    await expectDomainError(
      rt.query(
        'finance.opening_invoice.draft_source',
        { legalEntityId: usOrg.entity, partyId: custAdv, accountCode: '1100' },
        { actor: asUser(usOrg.owner), orgId: usOrg.orgId },
      ),
      'OPENING_INVOICE_NO_OPENING_LINE',
    );

    // 5. DB trigger opening_invoice_check() refuses wrong-side (line 3: 1100 CR, line 4: 2000 DR) and non-AR/AP (line 6: 3000 CR).
    for (const badLine of [3, 4, 6]) {
      await expect(
        adminQuery(
          `INSERT INTO ludy_finance.opening_invoice (org_id, entry_id, line_no, invoice_number, issue_date, amount)
           VALUES ($1::uuid, $2::uuid, $3, $4, '2025-12-01', 10.00)`,
          [usOrg.orgId, openingId, badLine, `BAD-LINE-${badLine}`],
        ),
      ).rejects.toThrow(/OPENING_INVOICE_WRONG_SIDE/);
    }

    // 6. Strict RLS & role isolation: viewer can read list but cannot write; other org cannot read or insert.
    const viewerList = await rt.query<OpeningInvoiceListResult>(
      'finance.opening_invoice.list',
      { legalEntityId: usOrg.entity },
      { actor: asUser(usOrg.viewer), orgId: usOrg.orgId },
    );
    expect(viewerList.lines).toHaveLength(2);
    await expectDomainError(
      rt.execute(
        'finance.opening_invoice.replace',
        {
          legalEntityId: usOrg.entity,
          partyId: custA,
          accountCode: '1100',
          invoices: [],
        },
        { actor: asUser(usOrg.viewer), orgId: usOrg.orgId, idempotencyKey: randomUUID() },
      ),
      'FORBIDDEN',
    );

    const otherOrgRows = await asTenant(otherOrg.orgId, otherOrg.owner, (q) =>
      q('SELECT count(*)::int AS n FROM ludy_finance.opening_invoice'),
    );
    expect(otherOrgRows.rows[0]?.n).toBe(0);
    await expect(
      asTenant(otherOrg.orgId, otherOrg.owner, (q) =>
        q(
          `INSERT INTO ludy_finance.opening_invoice (org_id, entry_id, line_no, invoice_number, issue_date, amount)
           VALUES ($1::uuid, $2::uuid, 1, 'CROSS-ORG', '2025-12-01', 10.00)`,
          [otherOrg.orgId, openingId],
        ),
      ),
    ).rejects.toThrow(/row-level security|OPENING_INVOICE_NO_OPENING_LINE/);

    // 7. Carry-over after reversing the opening entry and posting a new US GAAP opening entry.
    await seedOpeningEntry(
      usOrg,
      '2025-12-31',
      [
        { account: '1100', credit: '1250.50', partyId: custA },
        { account: '2000', debit: '840.25', partyId: vendorA },
        { account: '1100', debit: '200.00', partyId: custAdv },
        { account: '2000', credit: '150.00', partyId: vendorAdv },
        { account: '1010', credit: '1000.00' },
        { account: '3000', debit: '1360.25', partyId: custA },
      ],
      { sourceType: 'kernel.proposal', reversesEntryId: openingId },
    );

    // New opening entry keeps 1100 at 1250.50 (fits!) and reduces 2000 to 500.00 (exceeds_line for 840.25).
    const newOpeningId = await seedOpeningEntry(usOrg, '2025-12-31', [
      { account: '1100', debit: '1250.50', partyId: custA },
      { account: '2000', credit: '500.00', partyId: vendorA },
      { account: '3000', credit: '750.50' },
    ]);

    const preview = await rt.query<OpeningInvoiceCarryOverPreviewResult>(
      'finance.opening_invoice.carry_over_preview',
      { legalEntityId: usOrg.entity },
      { actor: asUser(usOrg.owner), orgId: usOrg.orgId },
    );
    expect(preview.sourceEntryId).toBe(openingId);
    expect(preview.targetEntryId).toBe(newOpeningId);
    expect(preview.fitting.map((i) => ({ num: i.invoiceNumber, amount: i.amount, code: i.accountCode }))).toEqual([
      { num: 'INV-US-01', amount: '500.25', code: '1100' },
      { num: 'INV-US-02', amount: '750.25', code: '1100' },
    ]);
    expect(preview.skipped.map((i) => ({ num: i.invoiceNumber, reason: i.reason }))).toEqual([
      { num: 'BILL-US-01', reason: 'exceeds_line' },
      { num: 'BILL-US-02', reason: 'exceeds_line' },
    ]);

    const carried = (await rt.execute(
      'finance.opening_invoice.carry_over',
      { legalEntityId: usOrg.entity },
      { actor: asUser(usOrg.owner), orgId: usOrg.orgId, idempotencyKey: randomUUID() },
    )) as OpeningInvoiceCarryOverResult;
    expect(carried.carriedCount).toBe(2);
    expect(carried.skippedCount).toBe(2);

    const afterCarry = await rt.query<OpeningInvoiceListResult>(
      'finance.opening_invoice.list',
      { legalEntityId: usOrg.entity },
      { actor: asUser(usOrg.owner), orgId: usOrg.orgId },
    );
    const arLine = afterCarry.lines.find((l) => l.accountCode === '1100');
    expect(arLine?.invoicedAmount).toBe('1250.5');
    expect(arLine?.invoices.map((i) => ({ num: i.invoiceNumber, amount: i.amount }))).toEqual([
      { num: 'INV-US-01', amount: '500.25' },
      { num: 'INV-US-02', amount: '750.25' },
    ]);
  });

  it('supports UK GAAP (GBP) and IFRS for SMEs (EUR) while keeping Vietnam TT133 + VND zero-regression', async () => {
    const ukOrg = await makeOrg(
      'UK-GAAP',
      { countryCode: 'GB', localizationPack: 'global', baseCurrency: 'GBP' },
      'uk_gaap',
    );
    const euOrg = await makeOrg(
      'IFRS-SME',
      { countryCode: 'DE', localizationPack: 'global', baseCurrency: 'EUR' },
      'ifrs_sme',
    );
    const vnOrg = await makeOrg('VN-TT133', { countryCode: 'VN', localizationPack: 'vn', baseCurrency: 'VND' });

    const ukCust = await seedParty(ukOrg, 'London Client Ltd');
    await seedOpeningEntry(ukOrg, '2025-12-31', [
      { account: '1100', debit: '99.95', partyId: ukCust },
      { account: '3000', credit: '99.95' },
    ]);
    const ukReplaced = (await rt.execute(
      'finance.opening_invoice.replace',
      {
        legalEntityId: ukOrg.entity,
        partyId: ukCust,
        accountCode: '1100',
        invoices: [{ invoiceNumber: 'UK-01', issueDate: '2025-12-01', dueDate: null, amount: '99.95' }],
      },
      { actor: asUser(ukOrg.owner), orgId: ukOrg.orgId, idempotencyKey: randomUUID() },
    )) as OpeningInvoiceReplaceResult;
    expect(ukReplaced.invoicedAmount).toBe('99.95');

    const euVendor = await seedParty(euOrg, 'Berlin Supplier GmbH');
    await seedOpeningEntry(euOrg, '2025-12-31', [
      { account: '1010', debit: '250.50' },
      { account: '2000', credit: '250.50', partyId: euVendor },
    ]);
    const euReplaced = (await rt.execute(
      'finance.opening_invoice.replace',
      {
        legalEntityId: euOrg.entity,
        partyId: euVendor,
        accountCode: '2000',
        invoices: [{ invoiceNumber: 'EU-01', issueDate: '2025-12-10', dueDate: '2026-01-10', amount: '250.50' }],
      },
      { actor: asUser(euOrg.owner), orgId: euOrg.orgId, idempotencyKey: randomUUID() },
    )) as OpeningInvoiceReplaceResult;
    expect(euReplaced.invoicedAmount).toBe('250.5');

    // Vietnam TT133 + VND: accepts 131/331 whole VND, rejects fractional VND and rejects Global 1100/2000.
    const vnCust = await seedParty(vnOrg, 'Cong ty Minh Anh');
    const vnOpeningId = await seedOpeningEntry(vnOrg, '2025-12-31', [
      { account: '131', debit: '1000000', partyId: vnCust },
      { account: '411', credit: '1000000', partyId: vnCust },
    ]);

    const vnReplaced = (await rt.execute(
      'finance.opening_invoice.replace',
      {
        legalEntityId: vnOrg.entity,
        partyId: vnCust,
        accountCode: '131',
        invoices: [{ invoiceNumber: 'HD-VN-01', issueDate: '2025-12-01', dueDate: null, amount: '600000' }],
      },
      { actor: asUser(vnOrg.owner), orgId: vnOrg.orgId, idempotencyKey: randomUUID() },
    )) as OpeningInvoiceReplaceResult;
    expect(vnReplaced.invoicedAmount).toBe('600000');
    expect(vnReplaced.remainingAmount).toBe('400000');

    // Fractional VND rejected.
    await expectDomainError(
      rt.execute(
        'finance.opening_invoice.replace',
        {
          legalEntityId: vnOrg.entity,
          partyId: vnCust,
          accountCode: '131',
          invoices: [{ invoiceNumber: 'HD-VN-FRAC', issueDate: '2025-12-01', dueDate: null, amount: '100.5' }],
        },
        { actor: asUser(vnOrg.owner), orgId: vnOrg.orgId, idempotencyKey: randomUUID() },
      ),
      'AMOUNT_SCALE',
    );

    // VN exceeds-line retains "dong" copy.
    const vnExceeds = await expectDomainError(
      rt.execute(
        'finance.opening_invoice.replace',
        {
          legalEntityId: vnOrg.entity,
          partyId: vnCust,
          accountCode: '131',
          invoices: [{ invoiceNumber: 'HD-VN-OVER', issueDate: '2025-12-01', dueDate: null, amount: '1000001' }],
        },
        { actor: asUser(vnOrg.owner), orgId: vnOrg.orgId, idempotencyKey: randomUUID() },
      ),
      'OPENING_INVOICE_EXCEEDS_LINE',
    );
    expect(vnExceeds.message).toContain('đồng');

    // VN rejects Global 1100/2000 on both replace and draft_source.
    await expectDomainError(
      rt.execute(
        'finance.opening_invoice.replace',
        {
          legalEntityId: vnOrg.entity,
          partyId: vnCust,
          accountCode: '1100',
          invoices: [{ invoiceNumber: 'HD-GLOBAL', issueDate: '2025-12-01', dueDate: null, amount: '1000' }],
        },
        { actor: asUser(vnOrg.owner), orgId: vnOrg.orgId, idempotencyKey: randomUUID() },
      ),
      'OPENING_INVOICE_NO_OPENING_LINE',
    );
    await expectDomainError(
      rt.query(
        'finance.opening_invoice.draft_source',
        { legalEntityId: vnOrg.entity, partyId: vnCust, accountCode: '2000' },
        { actor: asUser(vnOrg.owner), orgId: vnOrg.orgId },
      ),
      'OPENING_INVOICE_NO_OPENING_LINE',
    );

    // VN trigger refuses non-131/331 account (line 2: 411).
    await expect(
      adminQuery(
        `INSERT INTO ludy_finance.opening_invoice (org_id, entry_id, line_no, invoice_number, issue_date, amount)
         VALUES ($1::uuid, $2::uuid, 2, 'VN-BAD-411', '2025-12-01', 1000)`,
        [vnOrg.orgId, vnOpeningId],
      ),
    ).rejects.toThrow(/OPENING_INVOICE_WRONG_SIDE/);
  });
});
