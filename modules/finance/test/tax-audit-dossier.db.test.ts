// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration & RLS tests for Wave 8B-1 (issue #11096):
// 1. 7-account Balance-Sheet Supporting-Docs Roll-Forward (finance.tb_supporting.period)
//    with real period_balance_delta balances & auto-harvested Ludy tables
//    (balance_confirmation_request, employee_advance, expense_claim, fixed_asset,
//     depreciation_line, cash_voucher, journal_voucher, tax_risk_explanation).
// 2. 5-Folder Tax-Audit Dossier preview & R1 audited export (month & fiscal_year scopes,
//    respecting readFiscalYearEndMonth), real Wave 8A Folder 04_CIT_Expense_Evidence wiring,
//    verifyTaxAuditDossierManifest(), and metadata-only audit_event logging.
// 3. Viewer RBAC rejection on finance.tax_audit_dossier.export & original_files.
// 4. Strict cross-tenant & cross-legal-entity RLS isolation.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  TAX_AUDIT_DOSSIER_STATUS,
  zTaxAuditDossierExportOut,
  zTaxAuditDossierPreviewOut,
  zTbSupportingRollForwardOut,
  type TaxAuditDossierExportOut,
  type TaxAuditDossierPreviewOut,
  type TbSupportingRollForwardOut,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  TAX_AUDIT_DOSSIER_MAX_ORIGINAL_FILES,
  financeCommands,
  financeManifest,
  financeQueries,
  parseDeterministicZip,
  verifyTaxAuditDossierManifest,
  type TaxAuditDossierOriginalFilesMeta,
} from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('TB supporting roll-forward & 5-folder Tax-Audit Dossier DB & RLS (#11096)', () => {
  const dbName = `ludy_test_tax_dos_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function adminQuery<T = Record<string, unknown>>(
    text: string,
    values: unknown[] = [],
  ): Promise<T[]> {
    if (!adminPool) throw new Error('adminPool not initialized');
    const result = await adminPool.query(text, values);
    return result.rows as T[];
  }

  const identity = (name: string) =>
    upsertIdentity(appDb, {
      issuer: 'tax-dossier-test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@tax-dossier.test`,
      name: null,
    });

  type OrgCtx = { orgId: string; owner: string; entity: string };

  async function makeOrg(label: string, taxCode?: string): Promise<OrgCtx> {
    const owner = await identity(`owner-${label}`);
    const { orgId } = await createOrg(rt, asUser(owner), `Cong ty Tax Dossier ${label}`);
    if (taxCode) {
      await adminQuery('UPDATE ludy_kernel.tenant SET tax_code = $1 WHERE org_id = $2::uuid', [
        taxCode,
        orgId,
      ]);
    }
    const entities = await adminQuery<{ id: string }>(
      'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1::uuid AND is_default',
      [orgId],
    );
    const entity = entities[0]?.id;
    if (!entity) throw new Error('default legal entity missing');
    return { orgId, owner, entity };
  }

  async function seedParty(
    org: OrgCtx,
    name: string,
    opts: { taxCode?: string | null; kind?: 'organization' | 'person' } = {},
  ): Promise<string> {
    const id = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name, tax_code)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5)`,
      [org.orgId, id, opts.kind ?? 'organization', name, opts.taxCode ?? null],
    );
    return id;
  }

  async function seedFile(
    org: OrgCtx,
    filename: string,
    contentType = 'application/pdf',
  ): Promise<{ id: string; sha256: string }> {
    const id = randomUUID();
    const sha256 = createHash('sha256').update(`${id}:${filename}`).digest('hex');
    await adminQuery(
      `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, filename, content_type, size_bytes, source, created_by)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, 2048, 'upload', $7::uuid)`,
      [org.orgId, id, sha256, `org/${org.orgId}/${sha256}`, filename, contentType, org.owner],
    );
    return { id, sha256 };
  }

  /**
   * Seeds a balanced journal_entry + journal_line rows AND matching period_balance_delta rows
   * (mirroring ludy_finance.post_journal_entry) inside one transaction.
   */
  async function seedBalancedEntry(
    org: OrgCtx,
    entityId: string,
    opts: {
      entryDate: string;
      description: string;
      sourceType: string;
      sourceId: string;
      lines: ReadonlyArray<{
        accountCode: string;
        debit: string;
        credit: string;
        partyId?: string | null;
      }>;
    },
  ): Promise<string> {
    if (!adminPool) throw new Error('adminPool not initialized');
    const entryId = randomUUID();
    const periodMonth = `${opts.entryDate.slice(0, 7)}-01`;
    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO ludy_finance.journal_entry
           (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, $3::date, $4, $5, $6::uuid, $7::uuid)`,
        [org.orgId, entryId, opts.entryDate, opts.description, opts.sourceType, opts.sourceId, entityId],
      );
      for (let i = 0; i < opts.lines.length; i += 1) {
        const l = opts.lines[i]!;
        await client.query(
          `INSERT INTO ludy_finance.journal_line
             (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES ($1::uuid, $2::uuid, $3, $4, $5::numeric, $6::numeric, $7::uuid, $8::uuid)`,
          [org.orgId, entryId, i + 1, l.accountCode, l.debit, l.credit, l.partyId ?? null, entityId],
        );
      }
      // Populate period_balance_delta grouped by account_code
      await client.query(
        `INSERT INTO ludy_finance.period_balance_delta
           (org_id, entry_id, account_code, period_month, debit, credit, line_count, legal_entity_id)
         SELECT
           $1::uuid,
           $2::uuid,
           jl.account_code,
           $3::date,
           pg_catalog.sum(jl.debit),
           pg_catalog.sum(jl.credit),
           pg_catalog.count(*)::int,
           $4::uuid
         FROM ludy_finance.journal_line jl
         WHERE jl.org_id = $1::uuid AND jl.entry_id = $2::uuid
         GROUP BY jl.account_code`,
        [org.orgId, entryId, periodMonth, entityId],
      );
      await client.query('COMMIT');
      return entryId;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async function seedPurchaseDoc(
    org: OrgCtx,
    entityId: string,
    opts: {
      partyId: string;
      series: string;
      number: string;
      invoiceDate: string;
      subtotal: string;
      vatAmount: string;
      total: string;
      debitAccount?: string;
      lineDescription?: string;
    },
  ): Promise<string> {
    if (!adminPool) throw new Error('adminPool not initialized');
    const docId = randomUUID();
    const entryId = randomUUID();
    const debitAccount = opts.debitAccount ?? '6422';
    const periodMonth = `${opts.invoiceDate.slice(0, 7)}-01`;
    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO ludy_finance.purchase_document
           (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::date, 'VND', $7::numeric, $8::numeric, $9::numeric, 'purchase', $10::uuid)`,
        [
          org.orgId,
          docId,
          opts.partyId,
          opts.series,
          opts.number,
          opts.invoiceDate,
          opts.subtotal,
          opts.vatAmount,
          opts.total,
          entityId,
        ],
      );
      await client.query(
        `INSERT INTO ludy_finance.purchase_line
           (org_id, document_id, line_no, description, unit, quantity, unit_price, amount, vat_amount, debit_account, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, 1, $3, 'goi', 1, $4::numeric, $5::numeric, $6::numeric, $7, $8::uuid)`,
        [
          org.orgId,
          docId,
          opts.lineDescription ?? `Dich vu tu van ${opts.number}`,
          opts.subtotal,
          opts.subtotal,
          opts.vatAmount,
          debitAccount,
          entityId,
        ],
      );
      await client.query(
        `INSERT INTO ludy_finance.journal_entry
           (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, $3::date, $4, 'finance.purchase_document', $5::uuid, $6::uuid)`,
        [
          org.orgId,
          entryId,
          opts.invoiceDate,
          opts.lineDescription ?? `Mua hang ${opts.number}`,
          docId,
          entityId,
        ],
      );
      const lines: Array<{ accountCode: string; debit: string; credit: string; partyId: string | null }> = [
        { accountCode: debitAccount, debit: opts.subtotal, credit: '0', partyId: null },
      ];
      if (opts.vatAmount !== '0') {
        lines.push({ accountCode: '1331', debit: opts.vatAmount, credit: '0', partyId: null });
      }
      lines.push({ accountCode: '331', debit: '0', credit: opts.total, partyId: opts.partyId });
      for (let i = 0; i < lines.length; i += 1) {
        const l = lines[i]!;
        await client.query(
          `INSERT INTO ludy_finance.journal_line
             (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES ($1::uuid, $2::uuid, $3, $4, $5::numeric, $6::numeric, $7::uuid, $8::uuid)`,
          [org.orgId, entryId, i + 1, l.accountCode, l.debit, l.credit, l.partyId, entityId],
        );
      }
      await client.query(
        `INSERT INTO ludy_finance.period_balance_delta
           (org_id, entry_id, account_code, period_month, debit, credit, line_count, legal_entity_id)
         SELECT
           $1::uuid,
           $2::uuid,
           jl.account_code,
           $3::date,
           pg_catalog.sum(jl.debit),
           pg_catalog.sum(jl.credit),
           pg_catalog.count(*)::int,
           $4::uuid
         FROM ludy_finance.journal_line jl
         WHERE jl.org_id = $1::uuid AND jl.entry_id = $2::uuid
         GROUP BY jl.account_code`,
        [org.orgId, entryId, periodMonth, entityId],
      );
      await client.query('COMMIT');
      return docId;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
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
    await setRolePasswords(adminUrl, {
      ludy_app: 'tax-dos-app-pw',
      ludy_worker: 'tax-dos-worker-pw',
    });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'tax-dos-app-pw';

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

  it('evaluates 7-account roll-forward, exports verified 5-folder ZIP with Wave 8A Folder 04, logs audit_event, and enforces viewer RBAC', async () => {
    const org = await makeOrg('main', '0109988776');
    const customer = await seedParty(org, 'Khach hang An Phat', { taxCode: '0101112222' });
    const supplier = await seedParty(org, 'Cong ty Tu van Sao Mai', { taxCode: '0103334444' });
    const staff = await seedParty(org, 'Nguyen Van Tam', { kind: 'person' });

    // --- Seed 2026-06 prior-month balances ---
    // TK 131: 50,000,000 debit in 2026-06 (unchanged in 2026-07) + balance_confirmation_request in 2026-06 => carried_forward
    await seedBalancedEntry(org, org.entity, {
      entryDate: '2026-06-15',
      description: 'Doanh thu ban hang T06',
      sourceType: 'finance.manual_seed',
      sourceId: randomUUID(),
      lines: [
        { accountCode: '131', debit: '50000000', credit: '0', partyId: customer },
        { accountCode: '5111', debit: '0', credit: '50000000' },
      ],
    });
    await adminQuery(
      `INSERT INTO ludy_finance.balance_confirmation_request
         (org_id, id, legal_entity_id, party_id, direction, from_date, as_of_date, entity_name, party_name, closing_balance, status, created_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, '131', '2026-06-01'::date, '2026-06-30'::date, 'Cong ty Tax Dossier main', 'Khach hang An Phat', 50000000, 'confirmed', $5::uuid)`,
      [org.orgId, randomUUID(), org.entity, customer, org.owner],
    );

    // TK 141: 10,000,000 advance in 2026-06, fully settled in 2026-07 => settled
    await seedBalancedEntry(org, org.entity, {
      entryDate: '2026-06-10',
      description: 'Tam ung cong tac T06',
      sourceType: 'finance.manual_seed',
      sourceId: randomUUID(),
      lines: [
        { accountCode: '141', debit: '10000000', credit: '0', partyId: staff },
        { accountCode: '1121', debit: '0', credit: '10000000' },
      ],
    });
    const advId = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_finance.employee_advance
         (org_id, id, legal_entity_id, party_id, advance_date, amount, settled_amount, payout_account, purpose, status, created_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, '2026-06-10'::date, 10000000, 10000000, '1121', 'Cong tac Ha Noi', 'settled', $5::uuid)`,
      [org.orgId, advId, org.entity, staff, org.owner],
    );
    await seedBalancedEntry(org, org.entity, {
      entryDate: '2026-07-05',
      description: 'Hoan ung cong tac T07',
      sourceType: 'finance.manual_seed',
      sourceId: randomUUID(),
      lines: [
        { accountCode: '6422', debit: '10000000', credit: '0' },
        { accountCode: '141', debit: '0', credit: '10000000', partyId: staff },
      ],
    });
    await adminQuery(
      `INSERT INTO ludy_finance.expense_claim
         (org_id, id, legal_entity_id, party_id, kind, advance_id, claim_date, title, total_net, total_vat, total_amount, status, created_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'advance_settlement', $5::uuid, '2026-07-05'::date, 'Quyet toan cong tac Ha Noi', 10000000, 0, 10000000, 'approved', $6::uuid)`,
      [org.orgId, randomUUID(), org.entity, staff, advId, org.owner],
    );
    // Unapproved draft/pending_approval TK 141 records must NOT be harvested as supporting evidence
    await adminQuery(
      `INSERT INTO ludy_finance.employee_advance
         (org_id, id, legal_entity_id, party_id, advance_date, amount, settled_amount, payout_account, purpose, status, created_by)
       VALUES
         ($1::uuid, $2::uuid, $3::uuid, $4::uuid, '2026-07-10'::date, 5000000, 0, '1121', 'Tam ung nhap', 'draft', $5::uuid),
         ($1::uuid, $6::uuid, $3::uuid, $4::uuid, '2026-07-11'::date, 5000000, 0, '1121', 'Tam ung cho duyet', 'pending_approval', $5::uuid)`,
      [org.orgId, randomUUID(), org.entity, staff, org.owner, randomUUID()],
    );
    await adminQuery(
      `INSERT INTO ludy_finance.expense_claim
         (org_id, id, legal_entity_id, party_id, kind, advance_id, claim_date, title, total_net, total_vat, total_amount, status, created_by)
       VALUES
         ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'advance_settlement', $5::uuid, '2026-07-12'::date, 'Quyet toan nhap', 2000000, 0, 2000000, 'draft', $6::uuid),
         ($1::uuid, $7::uuid, $3::uuid, $4::uuid, 'advance_settlement', $5::uuid, '2026-07-13'::date, 'Quyet toan cho duyet', 2000000, 0, 2000000, 'pending_approval', $6::uuid)`,
      [org.orgId, randomUUID(), org.entity, staff, advId, org.owner, randomUUID()],
    );

    // TK 242: 24,000,000 prepaid in 2026-06, amortized 2,000,000 in 2026-07 with fixed_asset + depreciation_line => complete
    const prepaidAssetId = randomUUID();
    await seedBalancedEntry(org, org.entity, {
      entryDate: '2026-06-01',
      description: 'Chi phi tra truoc phan mem 12 thang',
      sourceType: 'finance.manual_seed',
      sourceId: randomUUID(),
      lines: [
        { accountCode: '242', debit: '24000000', credit: '0' },
        { accountCode: '1121', debit: '0', credit: '24000000' },
      ],
    });
    const depEntryId = await seedBalancedEntry(org, org.entity, {
      entryDate: '2026-07-31',
      description: 'Phan bo CPTT T07',
      sourceType: 'finance.depreciation',
      sourceId: randomUUID(),
      lines: [
        { accountCode: '6422', debit: '2000000', credit: '0' },
        { accountCode: '242', debit: '0', credit: '2000000' },
      ],
    });
    await adminQuery(
      `INSERT INTO ludy_finance.fixed_asset
         (org_id, id, legal_entity_id, kind, name, cost, asset_account, accumulated_account, expense_account, start_month, months)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'prepaid_cost', 'Ban quyen phan mem 12T', 24000000, '242', NULL, '6422', '2026-06-01'::date, 12)`,
      [org.orgId, prepaidAssetId, org.entity],
    );
    await adminQuery(
      `INSERT INTO ludy_finance.depreciation_line
         (org_id, id, legal_entity_id, asset_id, month, amount, entry_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, '2026-07-01'::date, 2000000, $5::uuid)`,
      [org.orgId, randomUUID(), org.entity, prepaidAssetId, depEntryId],
    );

    // TK 335: new_balance in 2026-07 with NO supporting records => needs_evidence (Wait: journal_entry is auto-harvested,
    // so let's test TK 3411 increasing from 100M -> 180M with cash_voucher in 2026-06 and journal_entry in 2026-07!)
    // Actually for 335, a direct journal_entry IS harvested as evidence (complete); for 331, we seed a 15M service purchase_document
    // in 2026-07 (which ALSO feeds Wave 8A Folder 04_CIT_Expense_Evidence!) without a balance_confirmation_request => needs_evidence!
    await seedPurchaseDoc(org, org.entity, {
      partyId: supplier,
      series: '1C26TSM',
      number: '0000777',
      invoiceDate: '2026-07-12',
      subtotal: '15000000',
      vatAmount: '1500000',
      total: '16500000',
      debitAccount: '6422',
      lineDescription: 'Dich vu tu van chien luoc T07',
    });
    // Non-confirmed balance_confirmation_request rows (draft/sent/viewed/disputed) must NOT mark TK 331 complete
    for (const nonConfirmedStatus of ['draft', 'sent', 'viewed', 'disputed'] as const) {
      await adminQuery(
        `INSERT INTO ludy_finance.balance_confirmation_request
           (org_id, id, legal_entity_id, party_id, direction, from_date, as_of_date, entity_name, party_name, closing_balance, status, created_by)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, '331', '2026-07-01'::date, '2026-07-31'::date, 'Cong ty Tax Dossier main', 'Cong ty Tu van Sao Mai', 16500000, $5, $6::uuid)`,
        [org.orgId, randomUUID(), org.entity, supplier, nonConfirmedStatus, org.owner],
      );
    }

    // TK 3411 (rolls up to TK 341): loan of 200M in 2026-06 verified via bank_line + bank_line_voucher_link
    if (!adminPool) throw new Error('adminPool missing');
    const loanBankLineId = randomUUID();
    const loanCvId = randomUUID();
    const loanEntryId = randomUUID();
    const loanClient = await adminPool.connect();
    try {
      await loanClient.query('BEGIN');
      await loanClient.query(
        `INSERT INTO ludy_finance.bank_line
           (org_id, id, bank_account, import_id, position, value_date, description, amount, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, '1121', $3::uuid, 1, '2026-06-20'::date, 'Giai ngan vay ngan hang', 200000000, $4::uuid)`,
        [org.orgId, loanBankLineId, randomUUID(), org.entity],
      );
      await loanClient.query(
        `INSERT INTO ludy_finance.cash_voucher
           (org_id, id, legal_entity_id, voucher_type, number, voucher_date, cash_account, description, amount, created_by)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'bank_credit', 1, '2026-06-20'::date, '1121', 'Giai ngan vay ngan hang', 200000000, $4::uuid)`,
        [org.orgId, loanCvId, org.entity, org.owner],
      );
      await loanClient.query(
        `INSERT INTO ludy_finance.journal_entry
           (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, '2026-06-20'::date, 'Giai ngan vay ngan hang', 'finance.cash_voucher', $3::uuid, $4::uuid)`,
        [org.orgId, loanEntryId, loanCvId, org.entity],
      );
      await loanClient.query(
        `INSERT INTO ludy_finance.journal_line
           (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES
           ($1::uuid, $2::uuid, 1, '1121', 200000000, 0, $3::uuid),
           ($1::uuid, $2::uuid, 2, '3411', 0, 200000000, $3::uuid)`,
        [org.orgId, loanEntryId, org.entity],
      );
      await loanClient.query(
        `INSERT INTO ludy_finance.period_balance_delta
           (org_id, entry_id, account_code, period_month, debit, credit, line_count, legal_entity_id)
         VALUES
           ($1::uuid, $2::uuid, '1121', '2026-06-01'::date, 200000000, 0, 1, $3::uuid),
           ($1::uuid, $2::uuid, '3411', '2026-06-01'::date, 0, 200000000, 1, $3::uuid)`,
        [org.orgId, loanEntryId, org.entity],
      );
      await loanClient.query(
        `INSERT INTO ludy_finance.bank_line_voucher_link
           (org_id, id, legal_entity_id, bank_line_id, voucher_id, linked_by)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::uuid)`,
        [org.orgId, randomUUID(), org.entity, loanBankLineId, loanCvId, org.owner],
      );
      await loanClient.query('COMMIT');
    } catch (err) {
      await loanClient.query('ROLLBACK');
      throw err;
    } finally {
      loanClient.release();
    }

    // Bare TK 335 journal_entry without attached file/explanation must report needs_evidence (never self-certify)
    await seedBalancedEntry(org, org.entity, {
      entryDate: '2026-07-20',
      description: 'Trich truoc chi phi khong co chung tu dinh kem',
      sourceType: 'finance.manual_seed',
      sourceId: randomUUID(),
      lines: [
        { accountCode: '6422', debit: '12000000', credit: '0' },
        { accountCode: '335', debit: '0', credit: '12000000' },
      ],
    });

    // Reversal of the 2026-06 loan entry posted in a LATER month (2026-08-05):
    // historical 2026-07 roll-forward must still retain the 2026-06-20 cash_voucher evidence as of 2026-07-31.
    const augReversalId = randomUUID();
    const revClient = await adminPool.connect();
    try {
      await revClient.query('BEGIN');
      await revClient.query(
        `INSERT INTO ludy_finance.journal_entry
           (org_id, id, entry_date, description, source_type, source_id, reverses_entry_id, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, '2026-08-05'::date, 'Dao giai ngan vay T08', 'finance.reversal', $3::uuid, $4::uuid, $5::uuid)`,
        [org.orgId, augReversalId, randomUUID(), loanEntryId, org.entity],
      );
      await revClient.query(
        `INSERT INTO ludy_finance.journal_line
           (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES
           ($1::uuid, $2::uuid, 1, '1121', 0, 200000000, $3::uuid),
           ($1::uuid, $2::uuid, 2, '3411', 200000000, 0, $3::uuid)`,
        [org.orgId, augReversalId, org.entity],
      );
      await revClient.query(
        `INSERT INTO ludy_finance.period_balance_delta
           (org_id, entry_id, account_code, period_month, debit, credit, line_count, legal_entity_id)
         VALUES
           ($1::uuid, $2::uuid, '3411', '2026-08-01'::date, 200000000, 0, 1, $3::uuid),
           ($1::uuid, $2::uuid, '1121', '2026-08-01'::date, 0, 200000000, 1, $3::uuid)`,
        [org.orgId, augReversalId, org.entity],
      );
      await revClient.query('COMMIT');
    } catch (err) {
      await revClient.query('ROLLBACK');
      throw err;
    } finally {
      revClient.release();
    }

    // Bank line for Folder 02 TK 112 reconciliation (amount <> 0 per CHECK constraint)
    await adminQuery(
      `INSERT INTO ludy_finance.bank_line
         (org_id, id, bank_account, import_id, position, value_date, description, amount, running_balance, legal_entity_id)
       VALUES ($1::uuid, $2::uuid, '1121', $3::uuid, 1, '2026-07-31'::date, 'So du cuoi ky T07', 166000000, 166000000, $4::uuid)`,
      [org.orgId, randomUUID(), randomUUID(), org.entity],
    );

    // Archived tax_filing_receipt for Folder 05
    const receiptFile = await seedFile(org, 'bien-nhan-01gtgt-2026-07.pdf', 'application/pdf');
    await adminQuery(
      `INSERT INTO ludy_finance.tax_filing_receipt
         (org_id, id, legal_entity_id, period, return_kind, file_id, file_sha256, file_name, content_type, receipt_number, submitted_on, recorded_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, '2026-07', 'vat_01_gtgt', $4::uuid, $5, 'bien-nhan-01gtgt-2026-07.pdf', 'application/pdf', 'TB-07-001', '2026-08-18'::date, $6::uuid)`,
      [org.orgId, randomUUID(), org.entity, receiptFile.id, receiptFile.sha256, org.owner],
    );

    // 1. Verify finance.tb_supporting.period
    const tbOut = await rt.query<TbSupportingRollForwardOut>(
      'finance.tb_supporting.period',
      { month: '2026-07', legalEntityId: org.entity },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(zTbSupportingRollForwardOut.safeParse(tbOut).success).toBe(true);
    const tbByCode = new Map(tbOut.accounts.map((a) => [a.accountCode, a]));
    expect(tbByCode.get('131')?.folderStatus).toBe('carried_forward');
    expect(tbByCode.get('131')?.currentClosingNet).toBe('50000000');
    expect(tbByCode.get('141')?.folderStatus).toBe('settled');
    expect(tbByCode.get('141')?.totalEvidenceCount).toBe(2);
    expect(tbByCode.get('242')?.folderStatus).toBe('complete');
    expect(tbByCode.get('242')?.currentClosingNet).toBe('22000000');
    expect(tbByCode.get('244')?.folderStatus).toBe('no_balance');
    expect(tbByCode.get('331')?.folderStatus).toBe('needs_evidence');
    expect(tbByCode.get('331')?.totalEvidenceCount).toBe(0);
    expect(tbByCode.get('331')?.currentClosingNet).toBe('16500000');
    expect(tbByCode.get('335')?.folderStatus).toBe('needs_evidence');
    expect(tbByCode.get('335')?.totalEvidenceCount).toBe(0);
    expect(tbByCode.get('335')?.currentClosingNet).toBe('12000000');
    expect(tbByCode.get('341')?.folderStatus).toBe('carried_forward');
    expect(tbByCode.get('341')?.totalEvidenceCount).toBe(1);
    expect(tbByCode.get('341')?.evidence[0]?.status).toBe('bank_verified');
    expect(tbByCode.get('341')?.currentClosingNet).toBe('200000000');

    // 2. Verify finance.tax_audit_dossier.preview (month scope)
    const preview = await rt.query<TaxAuditDossierPreviewOut>(
      'finance.tax_audit_dossier.preview',
      { scope: 'month', period: '2026-07', legalEntityId: org.entity },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(zTaxAuditDossierPreviewOut.safeParse(preview).success).toBe(true);
    expect(preview.status).toBe(TAX_AUDIT_DOSSIER_STATUS);
    expect(preview.periodStatuses[0]?.invoiceCount).toBe(1);
    expect(preview.periodStatuses[0]?.citFlaggedInvoiceCount).toBe(1);
    expect(preview.periodStatuses[0]?.citIncompleteInvoiceCount).toBe(1);
    expect(preview.periodStatuses[0]?.bankAccountCheckCount).toBe(1);
    expect(preview.periodStatuses[0]?.taxFilingReceiptCount).toBe(1);

    // Move the flagged 0000777 CIT invoice into waiting_client via a Wave 6A document_request:
    // CIT_EVIDENCE_INCOMPLETE finding and citIncompleteInvoiceCount must remain active (not dropped).
    const waitingBankLineId = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_finance.bank_line
         (org_id, id, bank_account, import_id, position, value_date, description, amount, legal_entity_id)
       VALUES ($1::uuid, $2::uuid, '1121', $3::uuid, 2, '2026-07-15'::date, 'TT HD 0000777 Sao Mai', -16500000, $4::uuid)`,
      [org.orgId, waitingBankLineId, randomUUID(), org.entity],
    );
    const waitingReqId = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_finance.document_request
         (org_id, id, legal_entity_id, recipient_name, channel, status, due_date, created_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'Cong ty Tu van Sao Mai', 'link', 'sent', '2026-07-28'::date, $4::uuid)`,
      [org.orgId, waitingReqId, org.entity, org.owner],
    );
    await adminQuery(
      `INSERT INTO ludy_finance.document_request_item
         (org_id, id, legal_entity_id, request_id, bank_line_id, status)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, 'pending')`,
      [org.orgId, randomUUID(), org.entity, waitingReqId, waitingBankLineId],
    );
    const waitingPreview = await rt.query<TaxAuditDossierPreviewOut>(
      'finance.tax_audit_dossier.preview',
      { scope: 'month', period: '2026-07', legalEntityId: org.entity },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(waitingPreview.periodStatuses[0]?.citIncompleteInvoiceCount).toBe(1);
    expect(
      waitingPreview.missingSourceFindings.some(
        (f) => f.code === 'CIT_EVIDENCE_INCOMPLETE' && f.messageEn.includes('waiting client'),
      ),
    ).toBe(true);

    // 3. Verify finance.tax_audit_dossier.export (R1 audited command)
    const exported = await rt.execute<TaxAuditDossierExportOut>(
      'finance.tax_audit_dossier.export',
      { scope: 'month', period: '2026-07', legalEntityId: org.entity },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(zTaxAuditDossierExportOut.safeParse(exported).success).toBe(true);
    expect(exported.status).toBe('DECLARATION_NOT_SENT');
    expect(exported.humanSigningRequired).toBe(true);
    expect(exported.autoSigned).toBe(false);
    expect(exported.autoFiled).toBe(false);

    const zipBytes = Buffer.from(exported.contentBase64, 'base64');
    const verified = verifyTaxAuditDossierManifest(zipBytes);
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.manifest.manifestSha256).toBe(exported.manifestSha256);
    }

    // Verify real Wave 8A Folder 04 CIT evidence CSV contains the flagged 16.5M service invoice
    const zipEntries = parseDeterministicZip(zipBytes);
    const citCsv = zipEntries.find((e) => e.path === '04_CIT_Expense_Evidence/cit_expense_evidence.csv');
    expect(citCsv).toBeDefined();
    expect(citCsv!.data.toString('utf8')).toContain('0000777');
    expect(citCsv!.data.toString('utf8')).toContain('16500000');

    // Verify Folder 05 includes draft HTKK_01GTGT_2026-07.xml because tenant has MST
    const vatXml = zipEntries.find((e) => e.path === '05_Tax_Filings/HTKK_01GTGT_2026-07.xml');
    expect(vatXml).toBeDefined();
    expect(vatXml!.data.toString('utf8')).toContain('0109988776');

    // Verify metadata-only audit_event was recorded by Runtime.execute()
    const auditRows = await adminQuery<{ command: string; detail: Record<string, unknown> }>(
      `SELECT command, detail
       FROM ludy_kernel.audit_event
       WHERE org_id = $1::uuid AND command = 'finance.tax_audit_dossier.export'
       ORDER BY occurred_at DESC
       LIMIT 1`,
      [org.orgId],
    );
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]?.detail.zip_sha256).toBe(exported.zipSha256);
    expect(auditRows[0]?.detail.manifest_sha256).toBe(exported.manifestSha256);

    // 4. Verify fiscal_year scope respects readFiscalYearEndMonth (non-calendar FY2027 ending March => 2026-04..2027-03)
    await adminQuery('DELETE FROM ludy_kernel.tax_profile WHERE org_id = $1::uuid', [org.orgId]);
    await adminQuery(
      `INSERT INTO ludy_kernel.tax_profile (org_id, obligations, fiscal_year_end_month, updated_by)
       VALUES ($1::uuid, ARRAY['vat_return'], 3, $2::uuid)`,
      [org.orgId, org.owner],
    );
    const fyPreview = await rt.query<TaxAuditDossierPreviewOut>(
      'finance.tax_audit_dossier.preview',
      { scope: 'fiscal_year', period: '2027', legalEntityId: org.entity },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(fyPreview.fiscalYearEndMonth).toBe(3);
    expect(fyPreview.periods).toHaveLength(12);
    expect(fyPreview.periods[0]).toBe('2026-04');
    expect(fyPreview.periods[11]).toBe('2027-03');
    // Months with zero data must be explicitly flagged in missingSourcePeriods
    expect(fyPreview.missingSourcePeriods).toContain('2026-04');
    expect(fyPreview.missingSourcePeriods).not.toContain('2026-07');

    // 5. Verify viewer RBAC: viewer can read preview & roll-forward, but is FORBIDDEN on export & original_files
    const viewer = await identity('viewer-main');
    await adminQuery(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'viewer')",
      [org.orgId, viewer],
    );
    const viewerPreview = await rt.query<TaxAuditDossierPreviewOut>(
      'finance.tax_audit_dossier.preview',
      { scope: 'month', period: '2026-07', legalEntityId: org.entity },
      { actor: asUser(viewer), orgId: org.orgId },
    );
    expect(viewerPreview.legalEntityId).toBe(org.entity);

    await expect(
      rt.execute(
        'finance.tax_audit_dossier.export',
        { scope: 'month', period: '2026-07', legalEntityId: org.entity },
        { actor: asUser(viewer), orgId: org.orgId },
      ),
    ).rejects.toThrow();

    await expect(
      rt.query(
        'finance.tax_audit_dossier.original_files',
        { scope: 'month', period: '2026-07', legalEntityId: org.entity },
        { actor: asUser(viewer), orgId: org.orgId },
      ),
    ).rejects.toThrow();
  });

  it('enforces strict cross-org and cross-legal-entity RLS isolation', async () => {
    const orgA = await makeOrg('rls-a');
    const orgB = await makeOrg('rls-b');

    const entityA2Rows = await adminQuery<{ id: string }>(
      `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
       VALUES ($1::uuid, 'Chi nhanh 2 orgA', 'company', $2::uuid)
       RETURNING id`,
      [orgA.orgId, orgA.owner],
    );
    const entityA2 = entityA2Rows[0]!.id;

    const partyA = await seedParty(orgA, 'NCC Entity A1', { taxCode: '0107000001' });
    const partyB = await seedParty(orgB, 'NCC Org B', { taxCode: '0108000002' });

    await seedPurchaseDoc(orgA, orgA.entity, {
      partyId: partyA,
      series: '1C26TA1',
      number: '0009101',
      invoiceDate: '2026-07-14',
      subtotal: '8000000',
      vatAmount: '800000',
      total: '8800000',
    });
    await seedPurchaseDoc(orgA, entityA2, {
      partyId: partyA,
      series: '1C26TA2',
      number: '0009102',
      invoiceDate: '2026-07-14',
      subtotal: '12000000',
      vatAmount: '1200000',
      total: '13200000',
    });
    await seedPurchaseDoc(orgB, orgB.entity, {
      partyId: partyB,
      series: '1C26TB1',
      number: '0009103',
      invoiceDate: '2026-07-14',
      subtotal: '20000000',
      vatAmount: '2000000',
      total: '22000000',
    });

    const tbA1 = await rt.query<TbSupportingRollForwardOut>(
      'finance.tb_supporting.period',
      { month: '2026-07', legalEntityId: orgA.entity },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const tbA2 = await rt.query<TbSupportingRollForwardOut>(
      'finance.tb_supporting.period',
      { month: '2026-07', legalEntityId: entityA2 },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const tbB = await rt.query<TbSupportingRollForwardOut>(
      'finance.tb_supporting.period',
      { month: '2026-07', legalEntityId: orgB.entity },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );

    expect(tbA1.accounts.find((a) => a.accountCode === '331')?.currentClosingNet).toBe('8800000');
    expect(tbA2.accounts.find((a) => a.accountCode === '331')?.currentClosingNet).toBe('13200000');
    expect(tbB.accounts.find((a) => a.accountCode === '331')?.currentClosingNet).toBe('22000000');

    const expA1 = await rt.execute<TaxAuditDossierExportOut>(
      'finance.tax_audit_dossier.export',
      { scope: 'month', period: '2026-07', legalEntityId: orgA.entity },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const csvA1 = parseDeterministicZip(Buffer.from(expA1.contentBase64, 'base64'))
      .find((e) => e.path === '01_Invoices/00_DanhMucHoaDon.csv')!
      .data.toString('utf8');
    expect(csvA1).toContain('0009101');
    expect(csvA1).not.toContain('0009102');
    expect(csvA1).not.toContain('0009103');
  });

  it('enforces two-sided 131/331, unnested DRI files, SQL explanation period cutoff, household VAT skip, preview/export VAT parity, non-calendar FY & superseded receipts, and batched original-file verification (#11232)', async () => {
    const org = await makeOrg('r13-2', '0108877665');
    const custA = await seedParty(org, 'Khach hang A', { taxCode: '0104000001' });
    const custB = await seedParty(org, 'Khach hang B', { taxCode: '0104000002' });
    const suppKept = await seedParty(org, 'NCC Goc', { taxCode: '0105000001' });
    const suppDup = await seedParty(org, 'NCC Trung', { taxCode: null });
    await adminQuery(
      'UPDATE ludy_kernel.party SET duplicate_of = $1::uuid WHERE org_id = $2::uuid AND id = $3::uuid',
      [suppKept, org.orgId, suppDup],
    );

    // 1. Two-sided TK 131: +100M Dr Customer A & -100M Cr Customer B (net 0, gross 200M) => needs_evidence (never no_balance!)
    await seedBalancedEntry(org, org.entity, {
      entryDate: '2026-07-05',
      description: 'Ban hang KH A',
      sourceType: 'finance.manual_seed',
      sourceId: randomUUID(),
      lines: [
        { accountCode: '131', debit: '100000000', credit: '0', partyId: custA },
        { accountCode: '5111', debit: '0', credit: '100000000' },
      ],
    });
    await seedBalancedEntry(org, org.entity, {
      entryDate: '2026-07-06',
      description: 'KH B ung truoc tien hang',
      sourceType: 'finance.manual_seed',
      sourceId: randomUUID(),
      lines: [
        { accountCode: '1121', debit: '100000000', credit: '0' },
        { accountCode: '131', debit: '0', credit: '100000000', partyId: custB },
      ],
    });

    // Duplicate party folding on TK 331: +50M Dr on duplicate + -50M Cr on kept => same canonical party => no_balance
    await seedBalancedEntry(org, org.entity, {
      entryDate: '2026-07-07',
      description: 'Mua hang NCC Goc',
      sourceType: 'finance.manual_seed',
      sourceId: randomUUID(),
      lines: [
        { accountCode: '6422', debit: '50000000', credit: '0' },
        { accountCode: '331', debit: '0', credit: '50000000', partyId: suppKept },
      ],
    });
    await seedBalancedEntry(org, org.entity, {
      entryDate: '2026-07-08',
      description: 'Tra tien NCC Trung (duplicate_of NCC Goc)',
      sourceType: 'finance.manual_seed',
      sourceId: randomUUID(),
      lines: [
        { accountCode: '331', debit: '50000000', credit: '0', partyId: suppDup },
        { accountCode: '1121', debit: '0', credit: '50000000' },
      ],
    });

    // 2. TK 3411 (rolls up to TK 341) purchase_document (no source_file_id) + document_request_item with TWO received_file_ids => both unnested!
    const depositDocId = await seedPurchaseDoc(org, org.entity, {
      partyId: suppKept,
      series: '1C26TDC',
      number: '0000341',
      invoiceDate: '2026-07-10',
      subtotal: '30000000',
      vatAmount: '0',
      total: '30000000',
      debitAccount: '3411',
      lineDescription: 'Hoan tra goc vay ngan han',
    });
    // Settle the 331 leg of depositDocId so 331 stays 0 for the duplicate-party test
    await seedBalancedEntry(org, org.entity, {
      entryDate: '2026-07-10',
      description: 'TT dat coc',
      sourceType: 'finance.manual_seed',
      sourceId: randomUUID(),
      lines: [
        { accountCode: '331', debit: '30000000', credit: '0', partyId: suppKept },
        { accountCode: '1121', debit: '0', credit: '30000000' },
      ],
    });
    const driBankLineId = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_finance.bank_line
         (org_id, id, bank_account, import_id, position, value_date, description, amount, legal_entity_id)
       VALUES ($1::uuid, $2::uuid, '1121', $3::uuid, 1, '2026-07-10'::date, 'CK dat coc 244', -30000000, $4::uuid)`,
      [org.orgId, driBankLineId, randomUUID(), org.entity],
    );
    const driReqId = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_finance.document_request
         (org_id, id, legal_entity_id, recipient_name, channel, status, due_date, created_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'NCC Goc', 'link', 'completed', '2026-07-25'::date, $4::uuid)`,
      [org.orgId, driReqId, org.entity, org.owner],
    );
    const driFile1 = await seedFile(org, 'hop-dong-dat-coc-1.pdf', 'application/pdf');
    const driFile2 = await seedFile(org, 'phu-luc-dat-coc-2.pdf', 'application/pdf');
    await adminQuery(
      `INSERT INTO ludy_finance.document_request_item
         (org_id, id, legal_entity_id, request_id, bank_line_id, matched_document_id, status, received_at, received_file_ids)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::uuid, 'matched', '2026-07-15T00:00:00Z'::timestamptz, ARRAY[$7::uuid, $8::uuid])`,
      [org.orgId, randomUUID(), org.entity, driReqId, driBankLineId, depositDocId, driFile1.id, driFile2.id],
    );

    // 3. SQL normalized period cutoff & 7-account filter on tax_risk_explanation:
    //    Seed TK 335 balance + future-period (2026-08) explanation + unrelated 2026-07 explanation + valid 2026-07 TK 335 explanation
    await seedBalancedEntry(org, org.entity, {
      entryDate: '2026-07-18',
      description: 'Trich truoc tien dien T07',
      sourceType: 'finance.manual_seed',
      sourceId: randomUUID(),
      lines: [
        { accountCode: '6422', debit: '8000000', credit: '0' },
        { accountCode: '335', debit: '0', credit: '8000000' },
      ],
    });
    const fp = 'a'.repeat(64);
    await adminQuery(
      `INSERT INTO ludy_finance.tax_risk_explanation
         (org_id, id, legal_entity_id, period, finding_key, finding_code, version, disposition, evidence_fingerprint, evidence_snapshot, explanation, recorded_by)
       VALUES
         ($1::uuid, $2::uuid, $3::uuid, '2026-08', 'tk-335-future', 'TK_335_FUTURE', 1, 'explained', $4, '{}'::jsonb, 'Future period explanation must be excluded in 2026-07', $5::uuid),
         ($1::uuid, $6::uuid, $3::uuid, '2026-07', 'unrelated-finding', 'OTHER_RISK', 1, 'explained', $4, '{}'::jsonb, 'Unrelated risk note', $5::uuid),
         ($1::uuid, $7::uuid, $3::uuid, '2026-07', 'tk-335-accrual', 'TK_335_ACCRUAL', 1, 'explained', $4, '{}'::jsonb, 'Bang tinh trich truoc chi phi dien T07', $5::uuid)`,
      [org.orgId, randomUUID(), org.entity, fp, org.owner, randomUUID(), randomUUID()],
    );

    const tb = await rt.query<TbSupportingRollForwardOut>(
      'finance.tb_supporting.period',
      { month: '2026-07', legalEntityId: org.entity },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const byCode = new Map(tb.accounts.map((a) => [a.accountCode, a]));
    // Two-sided 131: net 0, still needs_evidence (never no_balance)
    expect(byCode.get('131')?.currentClosingNet).toBe('0');
    expect(byCode.get('131')?.balanceChange).toBe('new_balance');
    expect(byCode.get('131')?.folderStatus).toBe('needs_evidence');
    // Canonical duplicate_of folded 331 => no_balance
    expect(byCode.get('331')?.folderStatus).toBe('no_balance');
    // Unnested DRI files on TK 341 => both files harvested
    expect(byCode.get('341')?.folderStatus).toBe('complete');
    expect(byCode.get('341')?.totalEvidenceCount).toBe(2);
    expect(byCode.get('341')?.evidence.map((e) => e.filename).sort()).toEqual([
      'hop-dong-dat-coc-1.pdf',
      'phu-luc-dat-coc-2.pdf',
    ]);
    // TK 335 matched only the 2026-07 explanation, excluding future 2026-08 and unrelated
    expect(byCode.get('335')?.folderStatus).toBe('complete');
    expect(byCode.get('335')?.totalEvidenceCount).toBe(1);
    expect(byCode.get('335')?.evidence[0]?.reference).toBe('TK_335_ACCRUAL');

    // 4. Non-calendar FY2027 (ends March) annual receipt matching & superseded receipt exclusion
    await adminQuery('DELETE FROM ludy_kernel.tax_profile WHERE org_id = $1::uuid', [org.orgId]);
    await adminQuery(
      `INSERT INTO ludy_kernel.tax_profile (org_id, obligations, fiscal_year_end_month, updated_by)
       VALUES ($1::uuid, ARRAY['vat_return', 'cit_finalization'], 3, $2::uuid)`,
      [org.orgId, org.owner],
    );
    const recOldFile = await seedFile(org, 'cit-2027-v1.pdf', 'application/pdf');
    const recNewFile = await seedFile(org, 'cit-2027-v2.pdf', 'application/pdf');
    const recWrongFyFile = await seedFile(org, 'cit-2026.pdf', 'application/pdf');
    const recPitCalFile = await seedFile(org, 'pit-2026.pdf', 'application/pdf');
    const recOldId = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_finance.tax_filing_receipt
         (org_id, id, legal_entity_id, period, return_kind, file_id, file_sha256, file_name, content_type, receipt_number, submitted_on, recorded_by)
       VALUES
         ($1::uuid, $2::uuid, $3::uuid, '2027', 'cit_03_tndn', $4::uuid, $5, 'cit-2027-v1.pdf', 'application/pdf', 'CIT-V1', '2027-06-01'::date, $6::uuid),
         ($1::uuid, $7::uuid, $3::uuid, '2026', 'cit_03_tndn', $8::uuid, $9, 'cit-2026.pdf', 'application/pdf', 'CIT-2026', '2026-06-01'::date, $6::uuid),
         ($1::uuid, $10::uuid, $3::uuid, '2026', 'pit_05_qtt', $11::uuid, $12, 'pit-2026.pdf', 'application/pdf', 'PIT-2026', '2027-03-20'::date, $6::uuid)`,
      [
        org.orgId,
        recOldId,
        org.entity,
        recOldFile.id,
        recOldFile.sha256,
        org.owner,
        randomUUID(),
        recWrongFyFile.id,
        recWrongFyFile.sha256,
        randomUUID(),
        recPitCalFile.id,
        recPitCalFile.sha256,
      ],
    );
    await adminQuery(
      `INSERT INTO ludy_finance.tax_filing_receipt
         (org_id, id, legal_entity_id, period, return_kind, file_id, file_sha256, file_name, content_type, receipt_number, submitted_on, supersedes_receipt_id, recorded_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, '2027', 'cit_03_tndn', $4::uuid, $5, 'cit-2027-v2.pdf', 'application/pdf', 'CIT-V2', '2027-06-15'::date, $6::uuid, $7::uuid)`,
      [org.orgId, randomUUID(), org.entity, recNewFile.id, recNewFile.sha256, recOldId, org.owner],
    );

    const fyExport = await rt.execute<TaxAuditDossierExportOut>(
      'finance.tax_audit_dossier.export',
      { scope: 'fiscal_year', period: '2027', legalEntityId: org.entity },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const fyZip = parseDeterministicZip(Buffer.from(fyExport.contentBase64, 'base64'));
    const filingJson = JSON.parse(
      fyZip.find((e) => e.path === '05_Tax_Filings/filing_records.json')!.data.toString('utf8'),
    ) as { taxFilingReceipts: Array<{ receiptNumber: string | null; period: string }> };
    // Non-superseded FY2027 CIT receipt (CIT-V2) and calendar-year 2026 PIT receipt (PIT-2026) are included;
    // superseded CIT-V1 and prior FY2026 CIT (CIT-2026) are excluded!
    expect(filingJson.taxFilingReceipts.map((r) => r.receiptNumber).sort()).toEqual([
      'CIT-V2',
      'PIT-2026',
    ]);

    // 5. Household entity skips 01/GTGT draft XML identically in preview & export
    const hhRows = await adminQuery<{ id: string }>(
      `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, tax_code, created_by)
       VALUES ($1::uuid, 'Ho kinh doanh Minh Anh', 'household', '8012345678', $2::uuid)
       RETURNING id`,
      [org.orgId, org.owner],
    );
    const hhEntity = hhRows[0]!.id;
    const hhPreview = await rt.query<TaxAuditDossierPreviewOut>(
      'finance.tax_audit_dossier.preview',
      { scope: 'month', period: '2026-07', legalEntityId: hhEntity },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const hhExport = await rt.execute<TaxAuditDossierExportOut>(
      'finance.tax_audit_dossier.export',
      { scope: 'month', period: '2026-07', legalEntityId: hhEntity },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(hhPreview.periodStatuses[0]?.hasVatDraftXml).toBe(false);
    expect(hhPreview.folderCounts.taxFilings).toBe(2);
    expect(hhExport.folderCounts.taxFilings).toBe(2);
    const hhPaths = parseDeterministicZip(Buffer.from(hhExport.contentBase64, 'base64')).map(
      (e) => e.path,
    );
    expect(hhPaths.some((p) => p.includes('HTKK_01GTGT'))).toBe(false);

    // 6. Preview/export VAT XML eligibility parity when entity has unsupported other-rate output VAT
    const otherRateEntityRows = await adminQuery<{ id: string }>(
      `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, tax_code, created_by)
       VALUES ($1::uuid, 'Cong ty Other Rate', 'company', '0107766554', $2::uuid)
       RETURNING id`,
      [org.orgId, org.owner],
    );
    const otherRateEntity = otherRateEntityRows[0]!.id;
    const saleDocId = randomUUID();
    const saleEntryId = randomUUID();
    const saleClient = await adminPool!.connect();
    try {
      await saleClient.query('BEGIN');
      await saleClient.query(
        `INSERT INTO ludy_finance.purchase_document
           (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, '1C26TKH', '0000888', '2026-07-12'::date, 'VND', 10000000, 700000, 10700000, 'sale', $4::uuid)`,
        [org.orgId, saleDocId, custA, otherRateEntity],
      );
      await saleClient.query(
        `INSERT INTO ludy_finance.purchase_line
           (org_id, document_id, line_no, description, unit, quantity, unit_price, amount, vat_amount, credit_account, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, 1, 'Hang hoa thue suat khac', 'goi', 1, 10000000, 10000000, 700000, '5111', $3::uuid)`,
        [org.orgId, saleDocId, otherRateEntity],
      );
      await saleClient.query(
        `INSERT INTO ludy_finance.journal_entry
           (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, '2026-07-12'::date, 'Ban hang KHAC', 'finance.purchase_document', $3::uuid, $4::uuid)`,
        [org.orgId, saleEntryId, saleDocId, otherRateEntity],
      );
      await saleClient.query(
        `INSERT INTO ludy_finance.journal_line
           (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES
           ($1::uuid, $2::uuid, 1, '131', 10700000, 0, $3::uuid, $4::uuid),
           ($1::uuid, $2::uuid, 2, '5111', 0, 10000000, NULL, $4::uuid),
           ($1::uuid, $2::uuid, 3, '33311', 0, 700000, NULL, $4::uuid)`,
        [org.orgId, saleEntryId, custA, otherRateEntity],
      );
      await saleClient.query('COMMIT');
    } catch (err) {
      await saleClient.query('ROLLBACK');
      throw err;
    } finally {
      saleClient.release();
    }

    const otherPreview = await rt.query<TaxAuditDossierPreviewOut>(
      'finance.tax_audit_dossier.preview',
      { scope: 'month', period: '2026-07', legalEntityId: otherRateEntity },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const otherExport = await rt.execute<TaxAuditDossierExportOut>(
      'finance.tax_audit_dossier.export',
      { scope: 'month', period: '2026-07', legalEntityId: otherRateEntity },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(otherPreview.periodStatuses[0]?.hasVatDraftXml).toBe(false);
    expect(otherPreview.folderCounts.taxFilings).toBe(2);
    expect(otherExport.folderCounts.taxFilings).toBe(2);
    expect(
      otherPreview.missingSourceFindings.some((f) => f.code === 'VAT_XML_SKIPPED_UNSUPPORTED'),
    ).toBe(true);
    expect(
      otherExport.missingSourceFindings.some((f) => f.code === 'VAT_XML_SKIPPED_UNSUPPORTED'),
    ).toBe(true);

    // 7. Batched RLS-scoped finance.tax_audit_dossier.original_files verifyFileIds mode + RBAC
    const verifiedBatch = await rt.query<TaxAuditDossierOriginalFilesMeta>(
      'finance.tax_audit_dossier.original_files',
      {
        scope: 'month',
        period: '2026-07',
        legalEntityId: org.entity,
        verifyFileIds: [driFile1.id, driFile2.id, randomUUID()],
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect((verifiedBatch.verifiedFiles ?? []).map((f) => f.id).sort()).toEqual(
      [driFile1.id, driFile2.id].sort(),
    );
    expect(TAX_AUDIT_DOSSIER_MAX_ORIGINAL_FILES).toBe(1900);

    const viewer = await identity('viewer-r13-2');
    await adminQuery(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'viewer')",
      [org.orgId, viewer],
    );
    await expect(
      rt.query(
        'finance.tax_audit_dossier.original_files',
        {
          scope: 'month',
          period: '2026-07',
          legalEntityId: org.entity,
          verifyFileIds: [driFile1.id],
        },
        { actor: asUser(viewer), orgId: org.orgId },
      ),
    ).rejects.toThrow();
  });

  it('evaluates Global us_gaap/USD roll-forward (1100, 2400+2500 loans) and supporting pack without VN CIT/HTKK leakage (#12513)', async () => {
    const owner = await identity('owner-global-us');
    const { orgId } = await createOrg(rt, asUser(owner), 'Acme US LLC', undefined, {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    const entities = await adminQuery<{ id: string }>(
      'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1::uuid AND is_default',
      [orgId],
    );
    const entity = entities[0]?.id;
    if (!entity) throw new Error('default legal entity missing for global org');
    const globalOrg: OrgCtx = { orgId, owner, entity };

    await rt.execute(
      'finance.books.configure_global',
      { legalEntityId: entity, regime: 'us_gaap' },
      { actor: asUser(owner), orgId },
    );

    const customer = await seedParty(globalOrg, 'Northwind Customer Inc');
    const vendor = await seedParty(globalOrg, 'Cloud Hosting LLC');

    // Prior month (2026-09): AR 1100 ($1,250.50) and Short-Term Debt 2400 ($4,000.00)
    await seedBalancedEntry(globalOrg, entity, {
      entryDate: '2026-09-15',
      description: 'US customer invoice AR 1100',
      sourceType: 'finance.manual_seed',
      sourceId: randomUUID(),
      lines: [
        { accountCode: '1100', debit: '1250.50', credit: '0', partyId: customer },
        { accountCode: '4000', debit: '0', credit: '1250.50' },
      ],
    });
    await seedBalancedEntry(globalOrg, entity, {
      entryDate: '2026-09-20',
      description: 'Short-term credit line drawdown 2400',
      sourceType: 'finance.manual_seed',
      sourceId: randomUUID(),
      lines: [
        { accountCode: '1010', debit: '4000.00', credit: '0' },
        { accountCode: '2400', debit: '0', credit: '4000.00' },
      ],
    });

    // Current month (2026-10): Long-Term Debt 2500 ($6,500.25) -> combined 2400+2500 = $10,500.25
    await seedBalancedEntry(globalOrg, entity, {
      entryDate: '2026-10-10',
      description: 'Long-term equipment loan 2500',
      sourceType: 'finance.manual_seed',
      sourceId: randomUUID(),
      lines: [
        { accountCode: '1010', debit: '6500.25', credit: '0' },
        { accountCode: '2500', debit: '0', credit: '6500.25' },
      ],
    });

    // Domestic USD purchase service invoice in 2026-10 (must NOT trigger VN import customs or VN CIT exposure!)
    const domesticDocId = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_finance.purchase_document
         (org_id, id, legal_entity_id, direction, party_id, invoice_date, invoice_series, invoice_number, currency, subtotal, vat_amount, total, payment_method)
       VALUES
         ($1::uuid, $2::uuid, $3::uuid, 'purchase', $4::uuid, '2026-10-12'::date, 'INV', 'US-0042', 'USD', 2500.00, 0, 2500.00, 'ACH')`,
      [orgId, domesticDocId, entity, vendor],
    );
    await seedBalancedEntry(globalOrg, entity, {
      entryDate: '2026-10-12',
      description: 'Domestic US cloud consulting invoice',
      sourceType: 'finance.purchase_document',
      sourceId: domesticDocId,
      lines: [
        { accountCode: '6200', debit: '2500.00', credit: '0' },
        { accountCode: '2000', debit: '0', credit: '2500.00', partyId: vendor },
      ],
    });

    // 1. Roll-forward query reads real balances on 1100, 2000, and combined 2400 + 2500 in USD
    const tb = await rt.query<TbSupportingRollForwardOut>(
      'finance.tb_supporting.period',
      { month: '2026-10', legalEntityId: entity },
      { actor: asUser(owner), orgId },
    );
    expect(zTbSupportingRollForwardOut.safeParse(tb).success).toBe(true);
    expect(tb.regime).toBe('us_gaap');
    expect(tb.bookCurrency).toBe('USD');

    const byCode = new Map(tb.accounts.map((a) => [a.accountCode, a]));
    expect(byCode.get('131')?.displayAccountCode).toBe('1100');
    expect(byCode.get('131')?.currentClosingNet).toBe('1250.5');
    expect(byCode.get('331')?.displayAccountCode).toBe('2000');
    expect(byCode.get('331')?.currentClosingNet).toBe('2500');
    expect(byCode.get('341')?.displayAccountCode).toBe('2400/2500');
    expect(byCode.get('341')?.priorClosingNet).toBe('4000');
    expect(byCode.get('341')?.currentClosingNet).toBe('10500.25');
    expect(byCode.get('341')?.deltaNet).toBe('6500.25');
    expect(byCode.get('341')?.balanceChange).toBe('increased');

    // 2. Preview must NOT trigger VN CIT import/threshold findings or VN HTKK XML missing-tax-code finding,
    //    and MUST explicitly surface EXPENSE_EVIDENCE_NOT_EVALUATED (info) so Folder 04 is never a false all-clear
    const preview = await rt.query<TaxAuditDossierPreviewOut>(
      'finance.tax_audit_dossier.preview',
      { scope: 'month', period: '2026-10', legalEntityId: entity },
      { actor: asUser(owner), orgId },
    );
    expect(zTaxAuditDossierPreviewOut.safeParse(preview).success).toBe(true);
    expect(preview.regime).toBe('us_gaap');
    expect(preview.bookCurrency).toBe('USD');
    expect(preview.periodStatuses[0]?.citFlaggedInvoiceCount).toBe(0);
    expect(preview.periodStatuses[0]?.citIncompleteInvoiceCount).toBe(0);
    expect(preview.missingSourceFindings.some((f) => f.code === 'CIT_EVIDENCE_INCOMPLETE')).toBe(false);
    expect(preview.missingSourceFindings.some((f) => f.code === 'VAT_XML_SKIPPED_NO_TAX_CODE')).toBe(false);
    expect(
      preview.missingSourceFindings.some(
        (f) =>
          f.code === 'EXPENSE_EVIDENCE_NOT_EVALUATED' &&
          f.folder === '04_CIT_Expense_Evidence' &&
          f.severity === 'info',
      ),
    ).toBe(true);

    // 3. Export produces valid Global Supporting Pack ZIP with USD headers, Account_2400-2500,
    //    explicit not_evaluated Folder 04 status, and zero VN leakage
    const exported = await rt.execute<TaxAuditDossierExportOut>(
      'finance.tax_audit_dossier.export',
      { scope: 'month', period: '2026-10', legalEntityId: entity },
      { actor: asUser(owner), orgId },
    );
    expect(zTaxAuditDossierExportOut.safeParse(exported).success).toBe(true);
    expect(exported.fileName).toBe('Ludy_SupportingPack_2026-10.zip');
    expect(exported.regime).toBe('us_gaap');
    expect(exported.bookCurrency).toBe('USD');
    expect(
      exported.missingSourceFindings.some((f) => f.code === 'EXPENSE_EVIDENCE_NOT_EVALUATED'),
    ).toBe(true);

    const entries = parseDeterministicZip(Buffer.from(exported.contentBase64, 'base64'));
    const entryMap = new Map(entries.map((e) => [e.path, Buffer.from(e.data).toString('utf8')]));
    expect(entryMap.has('03_TB_Supporting_Docs/Account_1100/supporting_docs.csv')).toBe(true);
    expect(entryMap.has('03_TB_Supporting_Docs/Account_2400-2500/rollforward.json')).toBe(true);
    expect(entryMap.has('02_Bank_Reconciliation/bank_1010_reconciliation.csv')).toBe(true);
    expect(entryMap.get('01_Invoices/00_Invoices_Register.csv')).toContain('(USD)');
    expect(entryMap.get('01_Invoices/00_Invoices_Register.csv')).not.toContain('(VND)');
    expect(entryMap.get('04_CIT_Expense_Evidence/expense_evidence.csv')).toContain('not_evaluated');
    expect(entryMap.get('04_CIT_Expense_Evidence/expense_evidence.csv')).not.toContain('Estimated exposure');
    expect(entryMap.get('04_CIT_Expense_Evidence/expense_evidence.csv')).not.toContain('TNDN');
    expect(entryMap.get('04_CIT_Expense_Evidence/expense_evidence.csv')).not.toContain('import_goods');
    expect(entryMap.get('04_CIT_Expense_Evidence/expense_evidence_summary.csv')).toContain('not_evaluated');
    expect(entryMap.get('04_CIT_Expense_Evidence/expense_evidence_summary.csv')).not.toContain(
      'Purchase invoices scanned',
    );

    const manifest = JSON.parse(entryMap.get('MANIFEST.sha256.json')!);
    expect(manifest.regime).toBe('us_gaap');
    expect(manifest.bookCurrency).toBe('USD');
    const verified = verifyTaxAuditDossierManifest(
      manifest,
      entries.filter((e) => e.path !== 'MANIFEST.sha256.json'),
    );
    expect(verified.ok).toBe(true);
  });
});
