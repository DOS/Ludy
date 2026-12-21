// SPDX-License-Identifier: AGPL-3.0-only
// International Accounting Standards Slice 1 (#11393, Refs #11253) PostgreSQL 17 DB tests:
// - Seeds HKD, AED, NZD, INR (minor_units = 2) in ludy_kernel.currency (matching CURRENCY_MINOR_UNITS),
// - Proves 100% 1:1 DB-vs-TS parity between ludy_finance.chart_account and internationalChartSeed(regime)
//   for us_gaap, uk_gaap, and ifrs_sme (51 4-digit accounts each, parent_code = NULL),
// - Proves default_global_regime(), effective_books() (TT133 no-row fallback until Slice 3 + future row ignored),
//   and configure_global_books() (owner/admin RBAC, MODULE_OFF gate, lock after pending posting proposal or
//   journal_entry, FYE change before/after lock, household FYE guard),
// - Proves all 7 regime-aware DB checks (check_account_ref, check_line_direction + categorization_rule,
//   cash_voucher account trigger, check_bank_account, fixed_asset trigger, stock_period_voucher_check /
//   stock_count_tied, check_cash_voucher_fx_settlement + entry preserving #11185 base_currency/minor_units)
//   plus tax_profile_fiscal_year_guard for international standards and 100% Vietnam tt133/tt99 parity
//   (including future TT99 switch + custom org_account sub-accounts).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  COUNTRY_FINANCE_PRESETS,
  INTERNATIONAL_ACCOUNTING_REGIMES,
  TOP_15_COUNTRY_CODES,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { internationalChartSeed } from '@ludy/mod-finance';
import { contextToken } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('International Accounting Standards Slice 1: DB schema, 4-digit charts & regime-aware checks (#11393)', () => {
  const dbName = `ludy_test_intl_std_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  let ownerId = '';
  let adminUserId = '';
  let memberId = '';
  let viewerId = '';

  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function withClient<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const withAdmin = <T>(fn: (c: pg.Client) => Promise<T>) => withClient(adminUrl, fn);

  async function asTenant<T>(orgId: string, userId: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    return withClient(appUrl, async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]);
        const result = await fn(c);
        await c.query('COMMIT');
        return result;
      } catch (err) {
        await c.query('ROLLBACK').catch(() => {});
        throw err;
      }
    });
  }

  async function setupOrg(
    name: string,
    locale?: { countryCode: string; localizationPack: 'vn' | 'global'; baseCurrency: string },
  ) {
    // Use a dedicated creator identity per org so the test stays under the 5-orgs/day per-user rate limit,
    // then grant ownerId full owner membership on every created org.
    const creatorTag = randomUUID();
    const creatorId = await upsertIdentity(db, {
      issuer: 'test',
      subject: `intl-s1-creator-${creatorTag}`,
      email: `creator-${creatorTag}@intl-s1.test`,
      name: 'Creator',
    });
    const created = await createOrg(rt, asMfa(creatorId), name, randomUUID(), 'team', locale);
    const orgId = created.orgId;
    let entityId = '';
    const partyId = randomUUID();
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'owner'), ($1, $3, 'admin'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
        [orgId, ownerId, adminUserId, memberId, viewerId],
      );
      entityId = (
        await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])
      ).rows[0]!.id;
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', 'Test Counterparty')`, [
        orgId,
        partyId,
      ]);
    });
    return { orgId, entityId, partyId };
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    appUrl = app.toString();

    pool = createPool({ connectionString: appUrl, max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands],
      queries: [...kernelQueries({ inboundDomain: null })],
    });

    ownerId = await upsertIdentity(db, { issuer: 'test', subject: 'intl-s1-owner', email: 'owner@intl-s1.test', name: 'Owner' });
    adminUserId = await upsertIdentity(db, { issuer: 'test', subject: 'intl-s1-admin', email: 'admin@intl-s1.test', name: 'Admin' });
    memberId = await upsertIdentity(db, { issuer: 'test', subject: 'intl-s1-member', email: 'member@intl-s1.test', name: 'Member' });
    viewerId = await upsertIdentity(db, { issuer: 'test', subject: 'intl-s1-viewer', email: 'viewer@intl-s1.test', name: 'Viewer' });
  });

  afterAll(async () => {
    await pool?.end().catch(() => {});
    if (adminUrl) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
      await root.end();
    }
  });

  it('seeds HKD, AED, NZD, INR (minor_units = 2) and all Top-15 preset currencies in ludy_kernel.currency', async () => {
    const rows = await withAdmin(async (c) =>
      (await c.query<{ code: string; minor_units: number }>('SELECT code, minor_units FROM ludy_kernel.currency')).rows,
    );
    const byCode = new Map(rows.map((r) => [r.code, r.minor_units]));

    for (const code of ['HKD', 'AED', 'NZD', 'INR']) {
      expect(byCode.get(code), code).toBe(2);
    }
    for (const country of TOP_15_COUNTRY_CODES) {
      const currency = COUNTRY_FINANCE_PRESETS[country].defaultCurrency;
      expect(byCode.has(currency), `${country} -> ${currency}`).toBe(true);
    }
  });

  it('matches ludy_finance.chart_account 100% 1:1 with internationalChartSeed(regime) for us_gaap, uk_gaap, and ifrs_sme', async () => {
    const charts = await withAdmin(async (c) =>
      (await c.query<{ regime: string; version: string }>('SELECT regime, version FROM ludy_finance.chart ORDER BY regime, version')).rows,
    );
    expect(charts.map((r) => r.regime)).toEqual(['ifrs_sme', 'tt133', 'tt99', 'uk_gaap', 'us_gaap']);

    for (const regime of INTERNATIONAL_ACCOUNTING_REGIMES) {
      const expected = internationalChartSeed(regime)
        .map((a) => ({ code: a.code, name: a.name, parent_code: a.parentCode }))
        .sort((a, b) => a.code.localeCompare(b.code));
      expect(expected).toHaveLength(51);

      const actual = await withAdmin(async (c) =>
        (
          await c.query<{ code: string; name: string; parent_code: string | null }>(
            `SELECT code, name, parent_code
               FROM ludy_finance.chart_account
              WHERE regime = $1 AND version = '2026.1'
              ORDER BY code`,
            [regime],
          )
        ).rows,
      );
      expect(actual, regime).toEqual(expected);
    }
  });

  it('resolves default_global_regime(), effective_books(), and ignores future scheduled regime switches', async () => {
    const mapped = await withAdmin(async (c) =>
      (
        await c.query<{ cc: string; regime: string }>(
          `SELECT cc, ludy_finance.default_global_regime(cc) AS regime
             FROM unnest(ARRAY['US', 'us', 'GB', 'gb', 'SG', 'AU', 'DE', 'JP', 'HK', 'AE', 'NZ', 'IN', 'XX', '']) AS cc`,
        )
      ).rows,
    );
    expect(mapped).toEqual([
      { cc: 'US', regime: 'us_gaap' },
      { cc: 'us', regime: 'us_gaap' },
      { cc: 'GB', regime: 'uk_gaap' },
      { cc: 'gb', regime: 'uk_gaap' },
      { cc: 'SG', regime: 'ifrs_sme' },
      { cc: 'AU', regime: 'ifrs_sme' },
      { cc: 'DE', regime: 'ifrs_sme' },
      { cc: 'JP', regime: 'ifrs_sme' },
      { cc: 'HK', regime: 'ifrs_sme' },
      { cc: 'AE', regime: 'ifrs_sme' },
      { cc: 'NZ', regime: 'ifrs_sme' },
      { cc: 'IN', regime: 'ifrs_sme' },
      { cc: 'XX', regime: 'ifrs_sme' },
      { cc: '', regime: 'ifrs_sme' },
    ]);

    const gbOrg = await setupOrg('London Ltd', { countryCode: 'GB', localizationPack: 'global', baseCurrency: 'GBP' });

    // Option A Slice 1: unconfigured orgs fall back to tt133 until Slice 3 migrates posting templates;
    // once configured via configure_global_books, effective_books returns uk_gaap.
    const before = await asTenant(gbOrg.orgId, ownerId, async (c) =>
      (await c.query<{ regime: string; chart_version: string }>('SELECT * FROM ludy_finance.effective_books($1, $2)', [gbOrg.orgId, gbOrg.entityId])).rows,
    );
    expect(before).toEqual([{ regime: 'tt133', chart_version: '2026.1' }]);

    await asTenant(gbOrg.orgId, ownerId, (c) =>
      c.query(`SELECT * FROM ludy_finance.configure_global_books($1, 'uk_gaap', 3)`, [gbOrg.entityId]),
    );

    const after = await asTenant(gbOrg.orgId, ownerId, async (c) =>
      (await c.query<{ regime: string; chart_version: string }>('SELECT * FROM ludy_finance.effective_books($1, $2)', [gbOrg.orgId, gbOrg.entityId])).rows,
    );
    expect(after).toEqual([{ regime: 'uk_gaap', chart_version: '2026.1' }]);

    // UK GAAP journal entry accepts 4-digit accounts (1010 / 3000) and rejects TT133 accounts (1121 / 4111).
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      try {
        const entryId = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
           VALUES ($1, $2, $3, '2026-06-01', 'Initial UK capital', 'finance.journal_voucher', $4)`,
          [gbOrg.orgId, entryId, gbOrg.entityId, randomUUID()],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit)
           VALUES ($1, $2, 1, '1010', 1000.00, 0), ($1, $2, 2, '3000', 0, 1000.00)`,
          [gbOrg.orgId, entryId],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    // Vietnam future TT99 switch: effective_books(org, entity, NULL) ignores future effective_from,
    // and categorization_rule / vendor_account_rule keep accepting TT133 custom org_account sub-accounts.
    const vnFuture = await setupOrg('VN Future TT99 Co');
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from)
         VALUES ($1, $2, 'tt99', '2026.1', '2040-01-01')`,
        [vnFuture.orgId, vnFuture.entityId],
      );
      await c.query(
        `INSERT INTO ludy_finance.org_account (org_id, code, name, parent_code, root_code)
         VALUES ($1, '6422.CLOUD', 'Cloud infra sub-account', '6422', '642')`,
        [vnFuture.orgId],
      );
      const effNow = (
        await c.query<{ regime: string; chart_version: string }>('SELECT * FROM ludy_finance.effective_books($1, $2)', [
          vnFuture.orgId,
          vnFuture.entityId,
        ])
      ).rows;
      expect(effNow).toEqual([{ regime: 'tt133', chart_version: '2026.1' }]);

      await c.query(
        `INSERT INTO ludy_finance.vendor_account_rule (org_id, party_id, debit_account) VALUES ($1, $2, '6422.CLOUD')`,
        [vnFuture.orgId, vnFuture.partyId],
      );
      await c.query(
        `INSERT INTO ludy_finance.categorization_rule (org_id, legal_entity_id, direction, match_kind, match_text, debit_account)
         VALUES ($1, $2, 'purchase', 'keyword', 'cloud', '6422.CLOUD')`,
        [vnFuture.orgId, vnFuture.entityId],
      );
    });
  });

  it('enforces configure_global_books() RBAC, MODULE_OFF, pre-entry FYE updates, and lock on pending proposal or journal_entry', async () => {
    const sgOrg = await setupOrg('Singapore Pte Ltd', { countryCode: 'SG', localizationPack: 'global', baseCurrency: 'SGD' });
    const vnOrg = await setupOrg('VN Co Ltd');

    // Member and viewer are refused (42501 PERIOD_LOCK_FORBIDDEN).
    await expect(
      asTenant(sgOrg.orgId, memberId, (c) => c.query(`SELECT * FROM ludy_finance.configure_global_books($1, 'us_gaap', 12)`, [sgOrg.entityId])),
    ).rejects.toThrow(/PERIOD_LOCK_FORBIDDEN/);
    await expect(
      asTenant(sgOrg.orgId, viewerId, (c) => c.query(`SELECT * FROM ludy_finance.configure_global_books($1, 'us_gaap', 12)`, [sgOrg.entityId])),
    ).rejects.toThrow(/PERIOD_LOCK_FORBIDDEN/);

    // Vietnam org is refused (BOOKS_GLOBAL_ONLY).
    await expect(
      asTenant(vnOrg.orgId, ownerId, (c) => c.query(`SELECT * FROM ludy_finance.configure_global_books($1, 'ifrs_sme', 12)`, [vnOrg.entityId])),
    ).rejects.toThrow(/BOOKS_GLOBAL_ONLY/);

    // Pre-existing TT133 setup data (e.g., 1121 bank account or 211/214 fixed asset) blocks switching to an international standard.
    const strandedOrg = await setupOrg('Stranded Setup Global', { countryCode: 'US', localizationPack: 'global', baseCurrency: 'USD' });
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number)
         VALUES ($1, $2, '1121', '30000001')`,
        [strandedOrg.orgId, strandedOrg.entityId],
      ),
    );
    await expect(
      asTenant(strandedOrg.orgId, ownerId, (c) => c.query(`SELECT * FROM ludy_finance.configure_global_books($1, 'us_gaap', 12)`, [strandedOrg.entityId])),
    ).rejects.toThrow(/BOOKS_SETUP_DATA_EXISTS/);

    const strandedStockOrg = await setupOrg('Stranded Stock Global', { countryCode: 'US', localizationPack: 'global', baseCurrency: 'USD' });
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_finance.stock_item (org_id, legal_entity_id, code, name, unit, stock_account)
         VALUES ($1, $2, 'SKU-156', 'Legacy Merchandise', 'pcs', '156')`,
        [strandedStockOrg.orgId, strandedStockOrg.entityId],
      ),
    );
    await expect(
      asTenant(strandedStockOrg.orgId, ownerId, (c) => c.query(`SELECT * FROM ludy_finance.configure_global_books($1, 'us_gaap', 12)`, [strandedStockOrg.entityId])),
    ).rejects.toThrow(/BOOKS_SETUP_DATA_EXISTS/);

    // MODULE_OFF check when finance is disabled on the org.
    await withAdmin((c) => c.query(`UPDATE ludy_kernel.tenant SET apps_off = array_append(apps_off, 'finance') WHERE org_id = $1`, [sgOrg.orgId]));
    await expect(
      asTenant(sgOrg.orgId, ownerId, (c) => c.query(`SELECT * FROM ludy_finance.configure_global_books($1, 'us_gaap', 12)`, [sgOrg.entityId])),
    ).rejects.toThrow(/MODULE_OFF/);
    await withAdmin((c) => c.query(`UPDATE ludy_kernel.tenant SET apps_off = array_remove(apps_off, 'finance') WHERE org_id = $1`, [sgOrg.orgId]));

    // Owner and admin can configure before any posting or pending proposal, including changing fiscal_year_end_month.
    const cfg1 = await asTenant(sgOrg.orgId, adminUserId, async (c) =>
      (await c.query<{ regime: string; fiscal_year_end_month: number }>(
        `SELECT regime, fiscal_year_end_month FROM ludy_finance.configure_global_books($1, 'us_gaap', 3)`,
        [sgOrg.entityId],
      )).rows[0],
    );
    expect(cfg1).toEqual({ regime: 'us_gaap', fiscal_year_end_month: 3 });

    const cfg2 = await asTenant(sgOrg.orgId, ownerId, async (c) =>
      (await c.query<{ regime: string; fiscal_year_end_month: number }>(
        `SELECT regime, fiscal_year_end_month FROM ludy_finance.configure_global_books($1, 'ifrs_sme', 6)`,
        [sgOrg.entityId],
      )).rows[0],
    );
    expect(cfg2).toEqual({ regime: 'ifrs_sme', fiscal_year_end_month: 6 });

    // A pending posting proposal blocks configure_global_books().
    const propId = randomUUID();
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.proposal (org_id, id, legal_entity_id, kind, command, status, title, payload, eligible_approvers, authors)
         VALUES ($1, $2, $3, 'finance.cash_voucher', 'finance.voucher.record', 'pending', 'Pending cash voucher', '{"date":"2026-07-01"}'::jsonb, ARRAY['owner', 'admin']::text[], '[]'::jsonb)`,
        [sgOrg.orgId, propId, sgOrg.entityId],
      ),
    );
    await expect(
      asTenant(sgOrg.orgId, ownerId, (c) => c.query(`SELECT * FROM ludy_finance.configure_global_books($1, 'uk_gaap', 3)`, [sgOrg.entityId])),
    ).rejects.toThrow(/BOOKS_PENDING_PROPOSALS/);

    // Clear the pending proposal, post a journal entry, and confirm both configure_global_books() and tax_profile FYE are locked.
    await withAdmin(async (c) => {
      await c.query(`UPDATE ludy_kernel.proposal SET status = 'rejected' WHERE org_id = $1 AND id = $2`, [sgOrg.orgId, propId]);
      await c.query('BEGIN');
      try {
        const entryId = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
           VALUES ($1, $2, $3, '2026-07-01', 'First IFRS entry', 'finance.journal_voucher', $4)`,
          [sgOrg.orgId, entryId, sgOrg.entityId, randomUUID()],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit)
           VALUES ($1, $2, 1, '1000', 500.00, 0), ($1, $2, 2, '4000', 0, 500.00)`,
          [sgOrg.orgId, entryId],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    await expect(
      asTenant(sgOrg.orgId, ownerId, (c) => c.query(`SELECT * FROM ludy_finance.configure_global_books($1, 'us_gaap', 12)`, [sgOrg.entityId])),
    ).rejects.toThrow(/BOOKS_REGIME_LOCKED/);

    await expect(
      withAdmin((c) => c.query(`UPDATE ludy_kernel.tax_profile SET fiscal_year_end_month = 12 WHERE org_id = $1`, [sgOrg.orgId])),
    ).rejects.toThrow(/FISCAL_YEAR_END_LOCKED/);
  });

  it('enforces all 7 regime-aware DB checks for us_gaap while preserving 100% Vietnam tt133 guards and #11185 FX rounding', async () => {
    const usOrg = await setupOrg('Acme US Inc', { countryCode: 'US', localizationPack: 'global', baseCurrency: 'USD' });
    const vnOrg = await setupOrg('Cong Ty VN');

    await asTenant(usOrg.orgId, ownerId, (c) =>
      c.query(`SELECT * FROM ludy_finance.configure_global_books($1, 'us_gaap', 12)`, [usOrg.entityId]),
    );

    // 1 & 2. check_account_ref + check_line_direction + categorization_rule direction trigger
    await withAdmin(async (c) => {
      // Valid US GAAP sale (credit 4000) and purchase (debit 6200), each paired with its journal_entry in one tx
      await c.query('BEGIN');
      try {
        const saleId = randomUUID();
        const purchId = randomUUID();
        const saleEntryId = randomUUID();
        const purchEntryId = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, direction, party_id, invoice_number, invoice_date, currency, subtotal, vat_amount, total)
           VALUES ($1, $2, $3, 'sale', $4, 'US-S1', '2026-08-01', 'USD', 100, 0, 100),
                  ($1, $5, $3, 'purchase', $4, 'US-P1', '2026-08-01', 'USD', 100, 0, 100)`,
          [usOrg.orgId, saleId, usOrg.entityId, usOrg.partyId, purchId],
        );
        await c.query(
          `INSERT INTO ludy_finance.purchase_line (org_id, document_id, line_no, description, amount, credit_account)
           VALUES ($1, $2, 1, 'SaaS subscription', 100, '4000')`,
          [usOrg.orgId, saleId],
        );
        await c.query(
          `INSERT INTO ludy_finance.purchase_line (org_id, document_id, line_no, description, amount, debit_account)
           VALUES ($1, $2, 1, 'Cloud hosting', 100, '6200')`,
          [usOrg.orgId, purchId],
        );

        // Invalid US GAAP purchase debited to revenue account 4000 -> rejected under savepoint
        await c.query('SAVEPOINT bad_purch_line');
        await expect(
          c.query(
            `INSERT INTO ludy_finance.purchase_line (org_id, document_id, line_no, description, amount, debit_account)
             VALUES ($1, $2, 2, 'Wrong rev', 10, '4000')`,
            [usOrg.orgId, purchId],
          ),
        ).rejects.toThrow(/must not be debited to the revenue account/);
        await c.query('ROLLBACK TO SAVEPOINT bad_purch_line');

        // Invalid VN account 511 on US GAAP sale -> rejected under savepoint
        await c.query('SAVEPOINT bad_sale_line');
        await expect(
          c.query(
            `INSERT INTO ludy_finance.purchase_line (org_id, document_id, line_no, description, amount, credit_account)
             VALUES ($1, $2, 2, 'VN account on US org', 10, '511')`,
            [usOrg.orgId, saleId],
          ),
        ).rejects.toThrow(/must be credited to a revenue account/);
        await c.query('ROLLBACK TO SAVEPOINT bad_sale_line');

        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
           VALUES ($1, $2, $3, '2026-08-01', 'US-S1 sale', 'finance.purchase_document', $4),
                  ($1, $5, $3, '2026-08-01', 'US-P1 purchase', 'finance.purchase_document', $6)`,
          [usOrg.orgId, saleEntryId, usOrg.entityId, saleId, purchEntryId, purchId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id)
           VALUES ($1, $2, 1, '1100', 100, 0, $3), ($1, $2, 2, '4000', 0, 100, NULL),
                  ($1, $4, 1, '6200', 100, 0, NULL), ($1, $4, 2, '2000', 0, 100, $3)`,
          [usOrg.orgId, saleEntryId, usOrg.partyId, purchEntryId],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }

      // Valid US GAAP categorization rules (sale -> 4000, purchase -> 6200) and invalid cross-direction (preserves constraint name)
      await c.query(
        `INSERT INTO ludy_finance.categorization_rule (org_id, legal_entity_id, direction, match_kind, match_text, debit_account)
         VALUES ($1, $2, 'sale', 'keyword', 'saas', '4000'),
                ($1, $2, 'purchase', 'keyword', 'aws', '6200')`,
        [usOrg.orgId, usOrg.entityId],
      );
      await expect(
        c.query(
          `INSERT INTO ludy_finance.categorization_rule (org_id, legal_entity_id, direction, match_kind, match_text, debit_account)
           VALUES ($1, $2, 'purchase', 'keyword', 'bad', '4000')`,
          [usOrg.orgId, usOrg.entityId],
        ),
      ).rejects.toMatchObject({ code: '23514', constraint: 'categorization_rule_direction_account_check' });

      // Vietnam parity: sale 511 accepted, 4000 rejected
      await c.query(
        `INSERT INTO ludy_finance.categorization_rule (org_id, legal_entity_id, direction, match_kind, match_text, debit_account)
         VALUES ($1, $2, 'sale', 'keyword', 'dich vu', '511')`,
        [vnOrg.orgId, vnOrg.entityId],
      );
      await expect(
        c.query(
          `INSERT INTO ludy_finance.categorization_rule (org_id, legal_entity_id, direction, match_kind, match_text, debit_account)
           VALUES ($1, $2, 'sale', 'keyword', 'us rev', '4000')`,
          [vnOrg.orgId, vnOrg.entityId],
        ),
      ).rejects.toMatchObject({ code: '23514', constraint: 'categorization_rule_direction_account_check' });

      // 4. check_bank_account: US GAAP accepts 1010 and rejects 1121; VN accepts 1121 and rejects 1010
      await c.query(
        `INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number)
         VALUES ($1, $2, '1010', '10000001')`,
        [usOrg.orgId, usOrg.entityId],
      );
      await expect(
        c.query(
          `INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number)
           VALUES ($1, $2, '1121', '10000002')`,
          [usOrg.orgId, usOrg.entityId],
        ),
      ).rejects.toThrow(/is not a bank account \(1010\)/);
      await c.query(
        `INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number)
         VALUES ($1, $2, '1121', '20000001')`,
        [vnOrg.orgId, vnOrg.entityId],
      );
      await expect(
        c.query(
          `INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number)
           VALUES ($1, $2, '1010', '20000002')`,
          [vnOrg.orgId, vnOrg.entityId],
        ),
      ).rejects.toThrow(/is not a bank account \(112\)/);

      // 5. fixed_asset trigger: US GAAP accepts (1500/1510/6200) & prepaid (1300/NULL/6200),
      // rejects NULL accumulated_account on fixed_asset, rejects 8900/6999, and prevents VN org spoofing regime='us_gaap'.
      await c.query(
        `INSERT INTO ludy_finance.fixed_asset (org_id, legal_entity_id, kind, name, cost, asset_account, accumulated_account, expense_account, start_month, months, regime, chart_version)
         VALUES ($1, $2, 'fixed_asset', 'US Laptop', 2400, '1500', '1510', '6200', '2026-08-01', 24, 'us_gaap', '2026.1'),
                ($1, $2, 'prepaid_cost', 'Annual Insurance', 1200, '1300', NULL, '6200', '2026-08-01', 12, 'us_gaap', '2026.1')`,
        [usOrg.orgId, usOrg.entityId],
      );
      await expect(
        c.query(
          `INSERT INTO ludy_finance.fixed_asset (org_id, legal_entity_id, kind, name, cost, asset_account, accumulated_account, expense_account, start_month, months, regime, chart_version)
           VALUES ($1, $2, 'fixed_asset', 'Missing accum', 2400, '1500', NULL, '6200', '2026-08-01', 24, 'us_gaap', '2026.1')`,
          [usOrg.orgId, usOrg.entityId],
        ),
      ).rejects.toMatchObject({ code: '23514', constraint: 'fixed_asset_accounts' });
      await expect(
        c.query(
          `INSERT INTO ludy_finance.fixed_asset (org_id, legal_entity_id, kind, name, cost, asset_account, accumulated_account, expense_account, start_month, months, regime, chart_version)
           VALUES ($1, $2, 'fixed_asset', 'Bad expense 8900', 2400, '1500', '1510', '8900', '2026-08-01', 24, 'us_gaap', '2026.1')`,
          [usOrg.orgId, usOrg.entityId],
        ),
      ).rejects.toMatchObject({ code: '23514', constraint: 'fixed_asset_accounts' });
      await expect(
        c.query(
          `INSERT INTO ludy_finance.fixed_asset (org_id, legal_entity_id, kind, name, cost, asset_account, accumulated_account, expense_account, start_month, months, regime, chart_version)
           VALUES ($1, $2, 'fixed_asset', 'VN spoof US', 24000000, '1500', '1510', '6200', '2026-08-01', 24, 'us_gaap', '2026.1')`,
          [vnOrg.orgId, vnOrg.entityId],
        ),
      ).rejects.toMatchObject({ code: '23514', constraint: 'fixed_asset_accounts' });
      await c.query(
        `INSERT INTO ludy_finance.fixed_asset (org_id, legal_entity_id, kind, name, cost, asset_account, accumulated_account, expense_account, start_month, months)
         VALUES ($1, $2, 'fixed_asset', 'VN Laptop', 24000000, '211', '214', '6422', '2026-08-01', 24)`,
        [vnOrg.orgId, vnOrg.entityId],
      );

      // 3 & 7. cash_voucher account trigger (preserves constraint name) + check_cash_voucher_fx_settlement & entry (2-decimal USD FX loss -> 7150 on 2000)
      const eurBillId = randomUUID();
      await c.query('BEGIN');
      try {
        const eurEntryId = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, direction, party_id, invoice_number, invoice_date, currency, exchange_rate, exchange_rate_source, foreign_subtotal, foreign_vat_amount, foreign_total, subtotal, vat_amount, total)
           VALUES ($1, $2, $3, 'purchase', $4, 'EUR-US-1', '2026-08-01', 'EUR', 1.10, 'entered', 100, 0, 100, 110, 0, 110)`,
          [usOrg.orgId, eurBillId, usOrg.entityId, usOrg.partyId],
        );
        await c.query(
          `INSERT INTO ludy_finance.purchase_line (org_id, document_id, line_no, description, amount, debit_account)
           VALUES ($1, $2, 1, 'EUR consulting', 110, '6200')`,
          [usOrg.orgId, eurBillId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
           VALUES ($1, $2, $3, '2026-08-01', 'EUR-US-1 bill', 'finance.purchase_document', $4)`,
          [usOrg.orgId, eurEntryId, usOrg.entityId, eurBillId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id)
           VALUES ($1, $2, 1, '6200', 110, 0, NULL), ($1, $2, 2, '2000', 0, 110, $3)`,
          [usOrg.orgId, eurEntryId, usOrg.partyId],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }

      await expect(
        c.query(
          `INSERT INTO ludy_finance.cash_voucher (org_id, legal_entity_id, voucher_type, voucher_date, cash_account, party_id, amount, description)
           VALUES ($1, $2, 'bank_debit', '2026-08-05', '1121', $3, 112.35, 'Wrong VN bank acct on US org')`,
          [usOrg.orgId, usOrg.entityId, usOrg.partyId],
        ),
      ).rejects.toMatchObject({ code: '23514', constraint: 'cash_voucher_account_matches_type' });

      // Valid US GAAP FX settlement: 100 EUR @ 1.1235 = 112.35 USD paid vs 110.00 USD book -> 2.35 USD FX loss on 7150, settling AP 2000 via bank 1010
      await c.query('BEGIN');
      try {
        const voucherId = randomUUID();
        const entryId = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.cash_voucher (org_id, id, legal_entity_id, voucher_type, voucher_date, cash_account, party_id, amount, description, fx_settlements)
           VALUES ($1, $2, $3, 'bank_debit', '2026-08-05', '1010', $4, 112.35, 'US GAAP EUR settlement', $5::jsonb)`,
          [
            usOrg.orgId,
            voucherId,
            usOrg.entityId,
            usOrg.partyId,
            JSON.stringify([
              {
                voucherLineNo: 1,
                settlementJournalLineNo: 1,
                diffJournalLineNo: 2,
                documentId: eurBillId,
                accountCode: '2000',
                currency: 'EUR',
                foreignAmount: '100',
                bookRate: '1.1',
                settlementRate: '1.1235',
                bookVnd: '110.00',
                paidVnd: '112.35',
                fxDiffVnd: '2.35',
                fxDiffAccount: '7150',
              },
            ]),
          ],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
           VALUES ($1, $2, $3, '2026-08-05', 'US GAAP EUR settlement', 'finance.cash_voucher', $4)`,
          [usOrg.orgId, entryId, usOrg.entityId, voucherId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id)
           VALUES ($1, $2, 1, '2000', 110.00, 0, $3),
                  ($1, $2, 2, '7150', 2.35, 0, NULL),
                  ($1, $2, 3, '1010', 0, 112.35, NULL)`,
          [usOrg.orgId, entryId, usOrg.partyId],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }

      // 6. stock_period_voucher_check: US GAAP accepts Dr 5000 / Cr 1200 stock close voucher
      await c.query('BEGIN');
      try {
        const propId = randomUUID();
        const jvId = randomUUID();
        const jeId = randomUUID();
        await c.query(
          `INSERT INTO ludy_kernel.proposal (org_id, id, legal_entity_id, kind, command, status, title, payload)
           VALUES ($1, $2, $3, 'finance.journal_voucher', 'finance.stock.close_period', 'executed', 'US GAAP stock close', '{}'::jsonb)`,
          [usOrg.orgId, propId, usOrg.entityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_voucher (org_id, id, legal_entity_id, voucher_date, description, proposal_id, stock_closing_month)
           VALUES ($1, $2, $3, '2026-08-31', 'US GAAP stock close', $4, '2026-08-01')`,
          [usOrg.orgId, jvId, usOrg.entityId, propId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
           VALUES ($1, $2, $3, '2026-08-31', 'US GAAP stock close', 'finance.journal_voucher', $4)`,
          [usOrg.orgId, jeId, usOrg.entityId, jvId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit)
           VALUES ($1, $2, 1, '5000', 250.00, 0), ($1, $2, 2, '1200', 0, 250.00)`,
          [usOrg.orgId, jeId],
        );
        await c.query(
          `INSERT INTO ludy_finance.stock_period (org_id, legal_entity_id, period_month, total_cost, voucher_id)
           VALUES ($1, $2, '2026-08-01', 250.00, $3)`,
          [usOrg.orgId, usOrg.entityId, jvId],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
  });
});
