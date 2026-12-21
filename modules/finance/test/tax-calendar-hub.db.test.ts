// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Unified Tax Calendar Hub & Cash Forecast FCT integration (Wave 5A-1, #9886):
// - Batch-reads tax_profile, tax_obligation_done, tax_filing_receipt, fct_assessment, and grouped TK 3335 PIT balance.
// - Computes FCT Circular 103 10-day (per_occurrence) and monthly (20th next month) deadlines.
// - Feeds unpaid/unfiled FCT payable estimates and markers into finance.cash_forecast.
// - Enforces strict cross-org RLS isolation and read-only viewer permissions (canMark === false).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { CashForecast, TaxCalendarHubOut } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeManifest, financeQueries } from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('Unified Tax Calendar Hub & Cash Forecast FCT (Wave 5A-1, #9886)', () => {
  const dbName = `ludy_test_taxcal_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  const identity = (name: string) =>
    upsertIdentity(appDb, {
      issuer: 'taxcal-test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@taxcal.test`,
      name: null,
    });

  type OrgCtx = { orgId: string; owner: string; viewer: string; entity: string };
  async function makeOrg(label: string): Promise<OrgCtx> {
    const owner = await identity(`owner-${label}`);
    const { orgId } = await createOrg(rt, asUser(owner), `Cong ty Lich Thue ${label}`);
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
    return { orgId, owner, viewer, entity };
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'taxcal-app-pw', ludy_worker: 'taxcal-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'taxcal-app-pw';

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

  it('builds unified tax calendar hub with FCT deadlines, PIT 3335 balance, receipts, cash-forecast FCT estimates, and RLS isolation', async () => {
    const orgA = await makeOrg('A');
    const orgB = await makeOrg('B');

    // Read DB Vietnam today so all relative dates fall cleanly inside the 90-day horizon.
    const todayRows = await adminQuery<{ d: string }>(
      "SELECT pg_catalog.to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS d",
    );
    const today = todayRows[0]!.d;
    const currentMonth = today.slice(0, 7);
    const currentYear = Number(today.slice(0, 4));

    // Configure monthly VAT + monthly PIT withholding on orgA
    await adminQuery(
      "UPDATE ludy_kernel.tenant SET vat_filing_period = 'month' WHERE org_id = $1::uuid",
      [orgA.orgId],
    );
    await adminQuery(
      `INSERT INTO ludy_kernel.tax_profile (org_id, obligations, pit_filing_period, fiscal_year_end_month, updated_by)
       VALUES ($1::uuid, ARRAY['pit_withholding', 'cit_provisional']::text[], 'month', 12, $2::uuid)`,
      [orgA.orgId, orgA.owner],
    );

    // Seed a posted journal entry crediting TK 3335 (PIT payable) = 4,500,000 in currentMonth
    const pitEntryId = randomUUID();
    const client = await adminPool!.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO ludy_finance.journal_entry
           (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, $3::date, 'PIT withholding accrual', 'finance.journal_voucher', $4::uuid, $5::uuid)`,
        [orgA.orgId, pitEntryId, today, randomUUID(), orgA.entity],
      );
      await client.query(
        `INSERT INTO ludy_finance.journal_line
           (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES
           ($1::uuid, $2::uuid, 1, '334', '4500000', '0', $3::uuid),
           ($1::uuid, $2::uuid, 2, '3335', '0', '4500000', $3::uuid)`,
        [orgA.orgId, pitEntryId, orgA.entity],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    // Seed an active FCT assessment dated today (so +10d dueDate is within [today, today + 90d])
    const fctId = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_finance.fct_assessment
         (org_id, id, legal_entity_id, period, contract_mode, service_category, currency,
          foreign_amount, exchange_rate, base_vnd, cit_rate, vat_rate,
          cit_taxable_vnd, cit_amount_vnd, vat_taxable_vnd, vat_amount_vnd,
          deductible_vat, status, journal_entry_id, created_by)
       VALUES
         ($1::uuid, $2::uuid, $3::uuid, $4, 'net', 'services_saas', 'USD',
          '1000', '25000', '25000000', '0.05', '0.05',
          '26315789', '1315789', '27700831', '1385042',
          true, 'posted', $5::uuid, $6::uuid)`,
      [orgA.orgId, fctId, orgA.entity, currentMonth, pitEntryId, orgA.owner],
    );

    // Query hub as owner (90d, per_occurrence)
    const hub = await rt.query<TaxCalendarHubOut>(
      'finance.tax_calendar.hub',
      { horizon: '90d', fctCadence: 'per_occurrence' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );

    expect(hub.legalEntityId).toBe(orgA.entity);
    expect(hub.horizon).toBe('90d');
    expect(hub.fctCadence).toBe('per_occurrence');

    const fctItem = hub.items.find((i) => i.obligation === 'fct_withholding');
    expect(fctItem).toBeDefined();
    expect(fctItem?.estimatedAmountVnd).toBe('2700831'); // 1315789 + 1385042
    expect(fctItem?.fctMeta?.eventDate).toBe(today);
    expect(fctItem?.fctMeta?.eventDateSource).toBe('journal_entry');
    expect(fctItem?.readiness).toBe('ready'); // +10 working days > 7d

    const pitItem = hub.items.find((i) => i.obligation === 'pit_withholding' && i.period === currentMonth);
    expect(pitItem).toBeDefined();
    expect(pitItem?.estimatedAmountVnd).toBe('4500000');
    expect(pitItem?.canMark).toBe(true);

    // Query hub as viewer -> read-only, canMark === false
    const viewerHub = await rt.query<TaxCalendarHubOut>(
      'finance.tax_calendar.hub',
      { horizon: 'year', year: currentYear, fctCadence: 'monthly' },
      { actor: asUser(orgA.viewer), orgId: orgA.orgId },
    );
    expect(viewerHub.horizon).toBe('year');
    expect(viewerHub.items.every((i) => i.canMark === false)).toBe(true);

    // Cash forecast includes the unpaid/unfiled FCT payable estimate and marker
    const forecast = await rt.query<CashForecast>(
      'finance.cash_forecast',
      { asOf: today, includeTaxEstimates: true },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const fctEst = forecast.taxEstimates.find((e) => e.kind === 'fct_payable');
    expect(fctEst).toBeDefined();
    expect(fctEst?.obligation).toBe('fct_withholding');
    expect(fctEst?.amount).toBe('2700831');
    expect(forecast.taxMarkers.some((m) => m.obligation === 'fct_withholding')).toBe(true);

    // Cross-org RLS isolation: orgB sees zero FCT items from orgA
    const orgBHub = await rt.query<TaxCalendarHubOut>(
      'finance.tax_calendar.hub',
      { horizon: '90d', fctCadence: 'per_occurrence' },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    expect(orgBHub.items.filter((i) => i.obligation === 'fct_withholding')).toHaveLength(0);
    expect(orgBHub.summary.estimatedFctOutflowVnd).toBe('0');
  });

  it('orders receipts by submitted_on DESC and pre-filters non-default entity statutoryDues before enrichment slicing (#9985)', async () => {
    const org = await makeOrg('R8');

    const todayRows = await adminQuery<{ d: string }>(
      "SELECT pg_catalog.to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS d",
    );
    const today = todayRows[0]!.d;
    const currentMonth = today.slice(0, 7);

    // Configure monthly VAT with a tax_profile backdated 8 months ago so >3 pre-creation VAT periods exist.
    await adminQuery(
      "UPDATE ludy_kernel.tenant SET vat_filing_period = 'month' WHERE org_id = $1::uuid",
      [org.orgId],
    );
    await adminQuery(
      `INSERT INTO ludy_kernel.tax_profile (org_id, obligations, pit_filing_period, fiscal_year_end_month, updated_by, created_at)
       VALUES ($1::uuid, ARRAY[]::text[], NULL, 12, $2::uuid, now() - interval '8 months')`,
      [org.orgId, org.owner],
    );

    // 1. Receipt ordering tie-break: newer submitted_on inserted earlier (older created_at) must beat a backfilled older submitted_on inserted later.
    const newerReceiptId = randomUUID();
    const backfilledOlderReceiptId = randomUUID();
    const client = await adminPool!.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL session_replication_role = replica');
      await client.query(
        `INSERT INTO ludy_finance.tax_filing_receipt (
           org_id, id, legal_entity_id, period, return_kind, file_id, file_sha256,
           file_name, content_type, receipt_number, submitted_on, recorded_by, created_at
         ) VALUES
           ($1::uuid, $2::uuid, $3::uuid, $4, 'vat_01_gtgt', $5::uuid, $6,
            'newer.pdf', 'application/pdf', 'TB-NEWER-SUBMITTED', ($7::date), $8::uuid, now() - interval '2 hours'),
           ($1::uuid, $9::uuid, $3::uuid, $4, 'vat_01_gtgt', $10::uuid, $6,
            'backfilled.pdf', 'application/pdf', 'TB-BACKFILLED-OLDER', ($7::date - interval '5 days')::date, $8::uuid, now())`,
        [
          org.orgId,
          newerReceiptId,
          org.entity,
          currentMonth,
          randomUUID(),
          'a'.repeat(64),
          today,
          org.owner,
          backfilledOlderReceiptId,
          randomUUID(),
        ],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    const defaultHub = await rt.query<TaxCalendarHubOut>(
      'finance.tax_calendar.hub',
      { horizon: '90d', fctCadence: 'per_occurrence' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const vatWithReceipt = defaultHub.items.find((i) => i.obligation === 'vat_return' && i.period === currentMonth);
    expect(vatWithReceipt?.receipt?.id).toBe(newerReceiptId);
    expect(vatWithReceipt?.receipt?.receiptNumber).toBe('TB-NEWER-SUBMITTED');

    // 2. Non-default entity created today: pre-creation VAT periods must be filtered BEFORE MAX_OPEN_VAT_ENRICH (3),
    // so currentMonth still gets VAT ledger tie enrichment.
    const branchRows = await adminQuery<{ id: string }>(
      `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, is_default, created_by)
       VALUES ($1::uuid, 'Chi nhanh moi R8', 'branch', false, $2::uuid)
       RETURNING id`,
      [org.orgId, org.owner],
    );
    const branchEntityId = branchRows[0]!.id;

    // Seed a 33311 VAT output journal line with no matching sales invoice -> triggers vat_ledger_mismatch when enriched.
    const jeClient = await adminPool!.connect();
    try {
      await jeClient.query('BEGIN');
      const jeId = randomUUID();
      await jeClient.query(
        `INSERT INTO ludy_finance.journal_entry
           (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, $3::date, 'VAT output mismatch seed', 'finance.journal_voucher', $4::uuid, $5::uuid)`,
        [org.orgId, jeId, today, randomUUID(), branchEntityId],
      );
      await jeClient.query(
        `INSERT INTO ludy_finance.journal_line
           (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES
           ($1::uuid, $2::uuid, 1, '131', '1000000', '0', $3::uuid),
           ($1::uuid, $2::uuid, 2, '33311', '0', '1000000', $3::uuid)`,
        [org.orgId, jeId, branchEntityId],
      );
      await jeClient.query('COMMIT');
    } catch (err) {
      await jeClient.query('ROLLBACK');
      throw err;
    } finally {
      jeClient.release();
    }

    const branchHub = await rt.query<TaxCalendarHubOut>(
      'finance.tax_calendar.hub',
      { legalEntityId: branchEntityId, horizon: '90d', fctCadence: 'per_occurrence' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const branchVat = branchHub.items.find((i) => i.obligation === 'vat_return' && i.period === currentMonth);
    expect(branchVat).toBeDefined();
    expect(branchVat?.blockerCount).toBe(1);
    expect(branchVat?.readinessNotes).toContain('vat_ledger_mismatch');
  });
});
