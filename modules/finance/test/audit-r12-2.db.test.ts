// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Audit R12-2 (#11044):
// 1. TT99 B02 521 single-counting parity between finance.statements.period, statementsWorkbook, and
//    finance.statement.line_drilldown, plus <= 366-day cap on B01/B02/B03 (primary & comparison)
//    and two-stage CTE voucher drilldown on B01, B02, and B03 cash 60/70.
// 2. Supplier Risk SQL: target_party_ids + single proposal join + deferred reversedSource check,
//    reversed stock-move exclusion in stockMoveRes, and TT58 percentage-method CIT rate = '0'.
// 3. Capitalization Guard SQL: disposed fixed_asset exclusion (no ended_month IS NULL filter),
//    cross-regime TT133 6421/6422 -> TT99 641/642 mapping, multi-party shared batch PiiShield,
//    bounded pending proposal surfacing (pendingProposalId), depreciation_line short-circuit,
//    and unconditional amount filter in Query 2.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import ExcelJS from 'exceljs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  JOURNAL_VOUCHER_COMMAND,
  JOURNAL_VOUCHER_KIND,
  zCapitalizationGuardReport,
  type CapitalizationGuardReport,
  type StatementLineDrilldown,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  financeCommands,
  financeManifest,
  financeQueries,
  type FinancialStatements,
} from '../src/index.ts';
import { buildReclassificationTag } from '../src/domain/capitalization-guard.ts';
import type { SupplierRiskScanResult } from '../src/domain/supplier-risk.ts';
import { buildStatementsWorkbook } from '../src/statements-export.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('Audit R12-2 SQL & accounting accuracy integration (#11044)', () => {
  const dbName = `ludy_test_r12_2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      issuer: 'r12-2-test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@audit-r12-2.test`,
      name: null,
    });

  type OrgCtx = { orgId: string; owner: string; entity: string };

  async function makeOrg(label: string): Promise<OrgCtx> {
    const owner = await identity(`owner-${label}`);
    const { orgId } = await createOrg(rt, asUser(owner), `Cong ty Audit R12-2 ${label}`);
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
    opts: { taxCode?: string | null; duplicateOf?: string | null } = {},
  ): Promise<string> {
    const id = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name, tax_code, duplicate_of)
       VALUES ($1::uuid, $2::uuid, 'organization', $3, $4, $5::uuid)`,
      [org.orgId, id, name, opts.taxCode ?? null, opts.duplicateOf ?? null],
    );
    return id;
  }

  async function seedEntry(
    org: OrgCtx,
    entityId: string,
    opts: {
      date: string;
      description: string;
      sourceType?: string;
      sourceId?: string;
      reversesEntryId?: string | null;
      lines: Array<{ account: string; debit: string; credit: string; partyId?: string | null; memo?: string | null }>;
    },
  ): Promise<string> {
    if (!adminPool) throw new Error('adminPool not initialized');
    const entryId = randomUUID();
    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO ludy_finance.journal_entry
           (org_id, id, entry_date, description, source_type, source_id, reverses_entry_id, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, $3::date, $4, $5, $6::uuid, $7::uuid, $8::uuid)`,
        [
          org.orgId,
          entryId,
          opts.date,
          opts.description,
          opts.sourceType ?? 'finance.journal_voucher',
          opts.sourceId ?? randomUUID(),
          opts.reversesEntryId ?? null,
          entityId,
        ],
      );
      for (let i = 0; i < opts.lines.length; i += 1) {
        const line = opts.lines[i]!;
        await client.query(
          `INSERT INTO ludy_finance.journal_line
             (org_id, entry_id, line_no, account_code, debit, credit, party_id, memo, legal_entity_id)
           VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7::uuid, $8, $9::uuid)`,
          [
            org.orgId,
            entryId,
            i + 1,
            line.account,
            line.debit,
            line.credit,
            line.partyId ?? null,
            line.memo ?? null,
            entityId,
          ],
        );
      }
      await client.query(
        `INSERT INTO ludy_finance.period_balance_delta
           (org_id, entry_id, account_code, period_month, debit, credit, line_count, legal_entity_id)
         SELECT
           org_id,
           entry_id,
           account_code,
           pg_catalog.date_trunc('month', $3::date)::date,
           pg_catalog.sum(debit),
           pg_catalog.sum(credit),
           pg_catalog.count(*)::int,
           legal_entity_id
         FROM ludy_finance.journal_line
         WHERE org_id = $1::uuid AND entry_id = $2::uuid
         GROUP BY org_id, entry_id, account_code, legal_entity_id`,
        [org.orgId, entryId, opts.date],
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
      date: string;
      subtotal: string;
      vatAmount: string;
      total: string;
      debitAccount?: string;
      lineDescription?: string;
      entryDescription?: string;
    },
  ): Promise<{ docId: string; entryId: string }> {
    if (!adminPool) throw new Error('adminPool not initialized');
    const docId = randomUUID();
    const entryId = randomUUID();
    const debitAccount = opts.debitAccount ?? '6422';
    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO ludy_finance.purchase_document
           (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::date, 'VND', $7, $8, $9, 'purchase', $10::uuid)`,
        [
          org.orgId,
          docId,
          opts.partyId,
          opts.series,
          opts.number,
          opts.date,
          opts.subtotal,
          opts.vatAmount,
          opts.total,
          entityId,
        ],
      );
      if (opts.lineDescription) {
        await client.query(
          `INSERT INTO ludy_finance.purchase_line
             (org_id, document_id, line_no, description, unit, quantity, unit_price, amount, vat_amount, debit_account, legal_entity_id)
           VALUES ($1::uuid, $2::uuid, 1, $3, 'goi', 1, $4::numeric, $5::numeric, $6::numeric, $7, $8::uuid)`,
          [
            org.orgId,
            docId,
            opts.lineDescription,
            opts.subtotal,
            opts.subtotal,
            opts.vatAmount,
            debitAccount,
            entityId,
          ],
        );
      }
      await client.query(
        `INSERT INTO ludy_finance.journal_entry
           (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, $3::date, $4, 'finance.purchase_document', $5::uuid, $6::uuid)`,
        [
          org.orgId,
          entryId,
          opts.date,
          opts.entryDescription ?? `Mua hang ${opts.number}`,
          docId,
          entityId,
        ],
      );
      const lines: Array<{ account: string; debit: string; credit: string; partyId: string | null }> = [
        { account: debitAccount, debit: opts.subtotal, credit: '0', partyId: null },
      ];
      if (opts.vatAmount !== '0') {
        lines.push({ account: '1331', debit: opts.vatAmount, credit: '0', partyId: null });
      }
      lines.push({ account: '331', debit: '0', credit: opts.total, partyId: opts.partyId });
      for (let i = 0; i < lines.length; i += 1) {
        const l = lines[i]!;
        await client.query(
          `INSERT INTO ludy_finance.journal_line
             (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7::uuid, $8::uuid)`,
          [org.orgId, entryId, i + 1, l.account, l.debit, l.credit, l.partyId, entityId],
        );
      }
      await client.query('COMMIT');
      return { docId, entryId };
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
    await setRolePasswords(adminUrl, { ludy_app: 'r12-app-pw', ludy_worker: 'r12-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'r12-app-pw';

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

  it('enforces TT99 B02 521 single-counting parity, 366-day cap on B01/B02, and two-stage drilldown on B01/B02/B03', async () => {
    const org = await makeOrg('stmt');
    const tt99Rows = await adminQuery<{ id: string }>(
      `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
       VALUES ($1::uuid, 'Cong ty TT99 R12', 'company', $2::uuid)
       RETURNING id`,
      [org.orgId, org.owner],
    );
    const tt99Entity = tt99Rows[0]!.id;
    await adminQuery(
      `INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from)
       VALUES ($1::uuid, $2::uuid, 'tt99', '2026.1', '2026-01-01')`,
      [org.orgId, tt99Entity],
    );

    const cust = await seedParty(org, 'Khach hang chinh');
    const custDup = await seedParty(org, 'Khach hang trung', { duplicateOf: cust });

    // TT99 2026-Q3: sale 50M, deduction Dr 521 5M, closing entry Dr 511 5M / Cr 521 5M, direct return Dr 511 1M
    await seedEntry(org, tt99Entity, {
      date: '2026-07-10',
      description: 'Ban hang Q3',
      lines: [
        { account: '131', debit: '50000000', credit: '0', partyId: custDup },
        { account: '511', debit: '0', credit: '50000000' },
      ],
    });
    await seedEntry(org, tt99Entity, {
      date: '2026-08-01',
      description: 'Chiet khau thuong mai 521',
      lines: [
        { account: '521', debit: '5000000', credit: '0' },
        { account: '131', debit: '0', credit: '5000000', partyId: cust },
      ],
    });
    await seedEntry(org, tt99Entity, {
      date: '2026-09-30',
      description: 'Ket chuyen giam tru doanh thu 521 sang 511',
      lines: [
        { account: '511', debit: '5000000', credit: '0' },
        { account: '521', debit: '0', credit: '5000000' },
      ],
    });
    await seedEntry(org, tt99Entity, {
      date: '2026-08-15',
      description: 'Hang ban bi tra lai ghi truc tiep 511',
      lines: [
        { account: '511', debit: '1000000', credit: '0' },
        { account: '131', debit: '0', credit: '1000000', partyId: cust },
      ],
    });

    const periodStmt = await rt.query<FinancialStatements>(
      'finance.statements.period',
      { period: '2026-Q3', legalEntityId: tt99Entity },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const b02Line = (code: string) => periodStmt.b02.lines.find((l) => l.code === code)?.amount;
    expect(b02Line('01')).toBe('50000000');
    expect(b02Line('02')).toBe('6000000');
    expect(b02Line('10')).toBe('44000000');

    // Drilldown line 02 and line 10 must match finance.statements.period to the dong
    const drill02 = await rt.query<StatementLineDrilldown>(
      'finance.statement.line_drilldown',
      {
        legalEntityId: tt99Entity,
        statement: 'b02',
        lineCode: '02',
        fromDate: '2026-07-01',
        toDate: '2026-09-30',
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(drill02.lineTotal.current).toBe('6000000');
    expect(drill02.vouchers).toHaveLength(2);

    const drill10 = await rt.query<StatementLineDrilldown>(
      'finance.statement.line_drilldown',
      {
        legalEntityId: tt99Entity,
        statement: 'b02',
        lineCode: '10',
        fromDate: '2026-07-01',
        toDate: '2026-09-30',
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(drill10.lineTotal.current).toBe('44000000');

    // Workbook export reads the exact same single-counted line 02 amount
    const xlsxBytes = await buildStatementsWorkbook(periodStmt, 'Cong ty TT99 R12');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(
      xlsxBytes.buffer.slice(xlsxBytes.byteOffset, xlsxBytes.byteOffset + xlsxBytes.byteLength) as ArrayBuffer,
    );
    const b02Sheet = wb.getWorksheet('B02-DN') ?? wb.worksheets[1];
    expect(b02Sheet).toBeDefined();
    let exportedLine02: unknown = null;
    b02Sheet?.eachRow((row) => {
      if (row.getCell(2).value === '02') {
        exportedLine02 = row.getCell(3).value;
      }
    });
    expect(Number(exportedLine02)).toBe(6_000_000);

    // B01 byParty drilldown (line 131) folds duplicate party onto kept party and enriches partyName post-LIMIT
    const drillB01 = await rt.query<StatementLineDrilldown>(
      'finance.statement.line_drilldown',
      {
        legalEntityId: tt99Entity,
        statement: 'b01',
        lineCode: '131',
        fromDate: '2026-07-01',
        toDate: '2026-09-30',
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(drillB01.lineTotal.current).toBe('44000000');
    expect(drillB01.vouchers.length).toBeGreaterThan(0);
    expect(drillB01.vouchers[0]?.partyName).toBe('Khach hang chinh');

    // TT133 B03 cash line 70 two-stage drilldown
    await seedEntry(org, org.entity, {
      date: '2026-07-05',
      description: 'Thu tien mat ban hang',
      lines: [
        { account: '1111', debit: '12000000', credit: '0' },
        { account: '5111', debit: '0', credit: '12000000' },
      ],
    });
    const drillB03Close = await rt.query<StatementLineDrilldown>(
      'finance.statement.line_drilldown',
      {
        legalEntityId: org.entity,
        statement: 'b03',
        lineCode: '70',
        fromDate: '2026-07-01',
        toDate: '2026-07-31',
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(drillB03Close.lineTotal.current).toBe('12000000');
    expect(drillB03Close.vouchers).toHaveLength(1);

    // <= 366-day cap enforced on B01 and B02 for BOTH primary and comparison ranges
    await expect(
      rt.query(
        'finance.statement.line_drilldown',
        {
          legalEntityId: tt99Entity,
          statement: 'b01',
          lineCode: '131',
          fromDate: '2025-01-01',
          toDate: '2026-06-01',
        },
        { actor: asUser(org.owner), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'INVALID', status: 422 });

    await expect(
      rt.query(
        'finance.statement.line_drilldown',
        {
          legalEntityId: tt99Entity,
          statement: 'b02',
          lineCode: '02',
          fromDate: '2026-07-01',
          toDate: '2026-09-30',
          compareFromDate: '2024-01-01',
          compareToDate: '2025-06-01',
        },
        { actor: asUser(org.owner), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'INVALID', status: 422 });
  });

  it('excludes reversed stock moves, matches bank vouchers with deferred reversal check, and returns 0 CIT rate for TT58 percentage-method orgs', async () => {
    const org = await makeOrg('supplier-risk');
    const supp = await seedParty(org, 'NCC Dich vu R12', { taxCode: '0100000001' });
    const suppSplit = await seedParty(org, 'NCC Tach hoa don R12', { taxCode: '0100000002' });
    const itemId = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_finance.stock_item (org_id, id, legal_entity_id, code, name, unit, stock_account, trade)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'SKU-R12', 'Vat tu mau', 'cai', '156', 'goods')`,
      [org.orgId, itemId, org.entity],
    );

    // 1. Round-million 10M service purchase invoice with a stock_move that was REVERSED -> must still be flagged as round_service_undocumented
    const { docId: serviceDocId } = await seedPurchaseDoc(org, org.entity, {
      partyId: supp,
      series: '1C26TR1',
      number: '0000101',
      date: '2026-07-10',
      subtotal: '10000000',
      vatAmount: '0',
      total: '10000000',
      debitAccount: '6422',
      lineDescription: 'Dich vu tu van tron trieu',
    });
    const origMoveId = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_finance.stock_move
         (org_id, id, legal_entity_id, item_id, move_date, quantity, source_type, document_id, line_no, line_attempt)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, '2026-07-10'::date, 1, 'document_line', $5::uuid, 1, 1)`,
      [org.orgId, origMoveId, org.entity, itemId, serviceDocId],
    );
    await adminQuery(
      `INSERT INTO ludy_finance.stock_move
         (org_id, legal_entity_id, item_id, move_date, quantity, source_type, reverses_move_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, '2026-07-11'::date, -1, 'reversal', $4::uuid)`,
      [org.orgId, org.entity, itemId, origMoveId],
    );

    // 2. Two 4.5M invoices in 7 days for suppSplit; invoice B has a REVERSED bank_debit voucher (must NOT count as settled)
    await seedPurchaseDoc(org, org.entity, {
      partyId: suppSplit,
      series: '1C26TR2',
      number: '0000201',
      date: '2026-07-12',
      subtotal: '4090909',
      vatAmount: '409091',
      total: '4500000',
    });
    const { docId: splitDocB } = await seedPurchaseDoc(org, org.entity, {
      partyId: suppSplit,
      series: '1C26TR2',
      number: '0000202',
      date: '2026-07-14',
      subtotal: '4090909',
      vatAmount: '409091',
      total: '4500000',
    });

    // Seed a bank_debit voucher matching splitDocB via proposal invoiceAllocations, then reverse its journal entry
    const revPropId = randomUUID();
    const revVoucherId = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_kernel.proposal (org_id, id, legal_entity_id, kind, command, status, title, payload)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'cash_voucher', 'finance.voucher.record', 'executed', 'UNC bi dao', $4::jsonb)`,
      [
        org.orgId,
        revPropId,
        org.entity,
        JSON.stringify({ invoiceAllocations: [{ documentId: splitDocB, amount: '4500000' }] }),
      ],
    );
    if (!adminPool) throw new Error('adminPool missing');
    const c = await adminPool.connect();
    let voucherEntryId = '';
    try {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.cash_voucher
           (org_id, id, legal_entity_id, voucher_type, voucher_date, cash_account, party_id, description, amount, proposal_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'bank_debit', '2026-07-15'::date, '1121', $4::uuid, 'UNC thanh toan', 4500000, $5::uuid)`,
        [org.orgId, revVoucherId, org.entity, suppSplit, revPropId],
      );
      voucherEntryId = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.journal_entry
           (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, '2026-07-15'::date, 'UNC', 'finance.cash_voucher', $3::uuid, $4::uuid)`,
        [org.orgId, voucherEntryId, revVoucherId, org.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES
           ($1::uuid, $2::uuid, 1, '331', 4500000, 0, $3::uuid, $4::uuid),
           ($1::uuid, $2::uuid, 2, '1121', 0, 4500000, NULL, $4::uuid)`,
        [org.orgId, voucherEntryId, suppSplit, org.entity],
      );
      await c.query('COMMIT');
    } catch (err) {
      await c.query('ROLLBACK');
      throw err;
    } finally {
      c.release();
    }
    // Reverse the bank_debit entry preserving exact line_no order (require_entry_mirrors)
    await seedEntry(org, org.entity, {
      date: '2026-07-16',
      description: 'Dao UNC',
      sourceType: 'finance.reversal',
      reversesEntryId: voucherEntryId,
      lines: [
        { account: '331', debit: '0', credit: '4500000', partyId: suppSplit },
        { account: '1121', debit: '4500000', credit: '0' },
      ],
    });

    const scanStandard = await rt.query<SupplierRiskScanResult>(
      'finance.supplier_risk.scan',
      { month: '2026-07', legalEntityId: org.entity },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(scanStandard.findings.some((f) => f.code === 'round_service_undocumented' && f.affectedDocumentIds.includes(serviceDocId))).toBe(true);
    expect(scanStandard.findings.some((f) => f.code === 'split_5m_cluster' && f.affectedDocumentIds.includes(splitDocB))).toBe(true);

    // 3. Opt into TT58 percentage method from 2027-01-01 (earliest valid fiscal-year start >= 2026-07-01)
    //    -> resolveSupplierRiskCitRate MUST return '0' (not swallow CIT_TT58_PERCENTAGE_METHOD into 0.20)
    await rt.execute(
      'finance.tt58.profile_set',
      {
        legalEntityId: org.entity,
        effectiveFrom: '2027-01-01',
        enabled: true,
        vatMethod: 'percentage',
        citMethod: 'percentage',
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    for (const [no, date] of [
      ['0000301', '2027-07-10'],
      ['0000302', '2027-07-12'],
    ] as const) {
      await seedPurchaseDoc(org, org.entity, {
        partyId: suppSplit,
        series: '1C27TR2',
        number: no,
        date,
        subtotal: '4090909',
        vatAmount: '409091',
        total: '4500000',
      });
    }
    const scanTt58Pct = await rt.query<SupplierRiskScanResult>(
      'finance.supplier_risk.scan',
      { month: '2027-07', legalEntityId: org.entity },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const splitFinding = scanTt58Pct.findings.find((f) => f.code === 'split_5m_cluster');
    expect(splitFinding).toBeDefined();
    expect(splitFinding?.citExposure).toBe('0');
    expect(splitFinding?.vatExposure).toBe('818182');
  });

  it('excludes disposed fixed assets, masks multi-party PII via shared PiiShield, surfaces pendingProposalId, short-circuits depreciation_line, and maps TT133 6421->641', async () => {
    const org = await makeOrg('cap-guard');
    const partyA = await seedParty(org, 'Cong ty TNHH Hoang Gia Alpha', { taxCode: '0100000011' });
    const partyB = await seedParty(org, 'Cong ty CP Minh Khang Beta', { taxCode: '0100000022' });

    // 1. Disposed fixed asset (ended_month IS NOT NULL) linked to a 45M purchase document -> MUST be excluded!
    const { docId: disposedDocId, entryId: disposedEntryId } = await seedPurchaseDoc(org, org.entity, {
      partyId: partyA,
      series: '1C26TCG',
      number: '0000301',
      date: '2026-03-10',
      subtotal: '45000000',
      vatAmount: '0',
      total: '45000000',
      debitAccount: '6422',
      lineDescription: 'May CNC da thanh ly',
      entryDescription: 'Mua may CNC da von hoa va thanh ly',
    });
    const disposedAssetId = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_finance.fixed_asset
         (org_id, id, legal_entity_id, kind, name, cost, asset_account, accumulated_account, expense_account, start_month, months, source_document_id, source_line_no, ended_month, end_reason, ended_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'fixed_asset', 'May CNC da thanh ly', 45000000, '2111', '2141', '6422', '2026-03-01'::date, 36, $4::uuid, 1, '2026-06-01'::date, 'Thanh ly', $5::uuid)`,
      [org.orgId, disposedAssetId, org.entity, disposedDocId, org.owner],
    );

    // 2. Depreciation entry (source_type = 'finance.journal_voucher' + depreciation_line row) with mixed credit -> excluded by depreciation_line anti-join
    const depEntryId = await seedEntry(org, org.entity, {
      date: '2026-03-31',
      description: 'Khau hao thang 03/2026',
      sourceType: 'finance.journal_voucher',
      lines: [
        { account: '6422', debit: '40000000', credit: '0' },
        { account: '331', debit: '0', credit: '40000000', partyId: partyA },
      ],
    });
    await adminQuery(
      `INSERT INTO ludy_finance.depreciation_line (org_id, legal_entity_id, asset_id, month, amount, entry_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, '2026-03-01'::date, 40000000, $4::uuid)`,
      [org.orgId, org.entity, disposedAssetId, depEntryId],
    );

    // 3. Multi-party manual voucher (resolved party_id is null) whose memo mentions BOTH parties & tax codes,
    //    plus a pending reclassification proposal carrying its [cap-reclass:<entryId>:1] tag
    const multiPartyEntryId = await seedEntry(org, org.entity, {
      date: '2026-03-15',
      description: 'Mua he thong may chu Dell PowerEdge tu Cong ty TNHH Hoang Gia Alpha 0100000011 va Cong ty CP Minh Khang Beta 0100000022',
      sourceType: 'finance.journal_voucher',
      lines: [
        { account: '6422', debit: '35000000', credit: '0' },
        { account: '331', debit: '0', credit: '20000000', partyId: partyA },
        { account: '331', debit: '0', credit: '15000000', partyId: partyB },
      ],
    });

    const pendingPropId = randomUUID();
    const tagMulti = buildReclassificationTag(multiPartyEntryId, 1);
    await adminQuery(
      `INSERT INTO ludy_kernel.proposal (org_id, id, legal_entity_id, kind, command, status, title, payload, eligible_approvers, authors)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, 'pending', 'Ket chuyen TSCD', $6::jsonb, ARRAY[$7::uuid], '[]'::jsonb)`,
      [
        org.orgId,
        pendingPropId,
        org.entity,
        JOURNAL_VOUCHER_KIND,
        JOURNAL_VOUCHER_COMMAND,
        JSON.stringify({
          legalEntityId: org.entity,
          description: `Ket chuyen TSCD sang TK 2111 ${tagMulti}`,
        }),
        org.owner,
      ],
    );

    const report = await rt.query<CapitalizationGuardReport>(
      'finance.fixed_asset.capitalization_guard',
      { fromDate: '2026-03-01', toDate: '2026-03-31', legalEntityId: org.entity },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(() => zCapitalizationGuardReport.parse(report)).not.toThrow();
    expect(report.candidates.map((c) => c.entryId)).toEqual([multiPartyEntryId]);
    expect(report.candidates.some((c) => c.entryId === disposedEntryId)).toBe(false);
    expect(report.candidates.some((c) => c.entryId === depEntryId)).toBe(false);

    const multiCand = report.candidates[0]!;
    expect(multiCand.partyId).toBeNull();
    expect(multiCand.pendingProposalId).toBe(pendingPropId);
    expect(multiCand.sanitizedDescription).toContain('Dell PowerEdge');
    expect(multiCand.sanitizedDescription).not.toContain('Hoang Gia Alpha');
    expect(multiCand.sanitizedDescription).not.toContain('Minh Khang Beta');
    expect(multiCand.sanitizedDescription).not.toContain('0100000011');
    expect(multiCand.sanitizedDescription).not.toContain('0100000022');

    // 4. Cross-regime TT133 6421 (2025-12-20, locked through 2025-12-31) -> TT99 (effective 2026-01-01)
    //    must map the reclassification credit account from TT133 6421 to TT99 641.
    const crossEntityRows = await adminQuery<{ id: string }>(
      `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
       VALUES ($1::uuid, 'Cong ty Chuyen TT99', 'company', $2::uuid)
       RETURNING id`,
      [org.orgId, org.owner],
    );
    const crossEntity = crossEntityRows[0]!.id;
    const crossEntryId = await seedEntry(org, crossEntity, {
      date: '2025-12-20',
      description: 'Mua thiet bi ban hang 2025',
      sourceType: 'finance.journal_voucher',
      lines: [
        { account: '6421', debit: '42000000', credit: '0' },
        { account: '331', debit: '0', credit: '42000000', partyId: partyA },
      ],
    });
    await adminQuery(
      `INSERT INTO ludy_finance.period_lock (org_id, legal_entity_id, locked_from, locked_through)
       VALUES ($1::uuid, $2::uuid, '2025-12-01'::date, '2025-12-31'::date)
       ON CONFLICT (org_id, legal_entity_id)
       DO UPDATE SET locked_from = EXCLUDED.locked_from, locked_through = EXCLUDED.locked_through`,
      [org.orgId, crossEntity],
    );
    await adminQuery(
      `INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from)
       VALUES ($1::uuid, $2::uuid, 'tt99', '2026.1', '2026-01-01')`,
      [org.orgId, crossEntity],
    );
    const crossReport = await rt.query<CapitalizationGuardReport>(
      'finance.fixed_asset.capitalization_guard',
      { fromDate: '2025-12-01', toDate: '2026-01-31', legalEntityId: crossEntity },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const crossCand = crossReport.candidates.find((c) => c.entryId === crossEntryId);
    expect(crossCand).toBeDefined();
    expect(crossCand?.reclassificationProposal.suggestedAssetAccount).toBe('211');
    expect(crossCand?.reclassificationProposal.input.lines[1]?.account).toBe('641');
  });
});
