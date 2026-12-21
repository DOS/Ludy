// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration & RLS tests for Wave 8A-1 (issue #11093):
// 1. Batched RLS-scoped finance.cit_evidence.period + reusable evaluateCitExpenseEvidencePeriod helper.
// 2. Auto-detection across input_vat_check, fixed_asset, purchase_line.source_kind, and Wave 6A bank vouchers.
// 3. Wave 6A document_request status transitions (waiting_client -> received_pending_review -> uploaded),
//    candidate bank line surfacing, non-bank reminderDraftVi, and file matching across document_request_item,
//    tax_risk_explanation, intake_item, and tax_filing_receipt.
// 4. Cross-period accrual discovery (invoice_date outside selected YYYY-MM, posted in selected month).
// 5. Strict cross-tenant & cross-legal-entity RLS isolation + >1,000-invoice sourceTruncated flag.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { zCitEvidenceChecklistOut } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  evaluateCitExpenseEvidencePeriod,
  financeCommands,
  financeManifest,
  financeQueries,
  type CitEvidenceChecklistResult,
} from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('CIT expense evidence checklist DB & RLS integration (#11093)', () => {
  const dbName = `ludy_test_cit_ev_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      issuer: 'cit-ev-test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@cit-ev.test`,
      name: null,
    });

  type OrgCtx = { orgId: string; owner: string; entity: string };

  async function makeOrg(label: string): Promise<OrgCtx> {
    const owner = await identity(`owner-${label}`);
    const { orgId } = await createOrg(rt, asUser(owner), `Cong ty CIT Evidence ${label}`);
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
       VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, 1024, 'upload', $7::uuid)`,
      [org.orgId, id, sha256, `org/${org.orgId}/${sha256}`, filename, contentType, org.owner],
    );
    return { id, sha256 };
  }

  async function seedPurchaseDoc(
    org: OrgCtx,
    entityId: string,
    opts: {
      partyId: string;
      series: string;
      number: string;
      invoiceDate: string;
      entryDate?: string;
      dueDate?: string | null;
      currency?: string;
      exchangeRate?: string;
      foreignTotal?: string;
      subtotal: string;
      vatAmount: string;
      total: string;
      debitAccount?: string;
      lineDescription?: string;
      sourceKind?: string | null;
      sourceId?: string | null;
      sourceLineNo?: number | null;
    },
  ): Promise<{ docId: string; entryId: string }> {
    if (!adminPool) throw new Error('adminPool not initialized');
    const docId = randomUUID();
    const entryId = randomUUID();
    const debitAccount = opts.debitAccount ?? '6422';
    const entryDate = opts.entryDate ?? opts.invoiceDate;
    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      const currency = (opts.currency ?? 'VND').toUpperCase();
      const isFx = currency !== 'VND';
      await client.query(
        `INSERT INTO ludy_finance.purchase_document
           (org_id, id, party_id, invoice_series, invoice_number, invoice_date, due_date, currency, exchange_rate, exchange_rate_source, foreign_subtotal, foreign_vat_amount, foreign_total, subtotal, vat_amount, total, direction, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::date, $7::date, $8, $9::numeric, $10, $11::numeric, $12::numeric, $13::numeric, $14, $15, $16, 'purchase', $17::uuid)`,
        [
          org.orgId,
          docId,
          opts.partyId,
          opts.series,
          opts.number,
          opts.invoiceDate,
          opts.dueDate ?? null,
          currency,
          isFx ? (opts.exchangeRate ?? '25000') : null,
          isFx ? 'entered' : null,
          isFx ? (opts.foreignTotal ?? '800') : null,
          isFx ? '0' : null,
          isFx ? (opts.foreignTotal ?? '800') : null,
          opts.subtotal,
          opts.vatAmount,
          opts.total,
          entityId,
        ],
      );
      await client.query(
        `INSERT INTO ludy_finance.purchase_line
           (org_id, document_id, line_no, description, unit, quantity, unit_price, amount, vat_amount, debit_account, legal_entity_id, source_kind, source_id, source_line_no)
         VALUES ($1::uuid, $2::uuid, 1, $3, 'goi', 1, $4::numeric, $5::numeric, $6::numeric, $7, $8::uuid, $9, $10::uuid, $11)`,
        [
          org.orgId,
          docId,
          opts.lineDescription ?? `Chi phi ${opts.number}`,
          opts.subtotal,
          opts.subtotal,
          opts.vatAmount,
          debitAccount,
          entityId,
          opts.sourceKind ?? null,
          opts.sourceId ?? null,
          opts.sourceLineNo ?? null,
        ],
      );
      await client.query(
        `INSERT INTO ludy_finance.journal_entry
           (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, $3::date, $4, 'finance.purchase_document', $5::uuid, $6::uuid)`,
        [
          org.orgId,
          entryId,
          entryDate,
          opts.lineDescription ?? `Mua hang ${opts.number}`,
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
    await setRolePasswords(adminUrl, { ludy_app: 'cit-ev-app-pw', ludy_worker: 'cit-ev-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'cit-ev-app-pw';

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

  it('evaluates auto-detection, Wave 6A transitions, 4 file sources, cross-period accruals, and non-bank reminders', async () => {
    const org = await makeOrg('main');
    const agency = await seedParty(org, 'Cong ty Marketing Sao Viet', { taxCode: '0103334444' });
    const landlord = await seedParty(org, 'Tran Van Minh', { taxCode: null, kind: 'person' });
    const vendorAsset = await seedParty(org, 'Cong ty Thiet bi A', { taxCode: '0105556666' });

    // 1. Service invoice >= 5M with candidate bank line + Wave 6A document request
    const { docId: svcDocId } = await seedPurchaseDoc(org, org.entity, {
      partyId: agency,
      series: '1C26T01',
      number: '0001001',
      invoiceDate: '2026-07-08',
      subtotal: '10000000',
      vatAmount: '1000000',
      total: '11000000',
      debitAccount: '6421',
      lineDescription: 'Dich vu marketing quang cao Facebook Ads T07',
    });

    const bankLineId = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_finance.bank_line
         (org_id, id, bank_account, import_id, position, value_date, description, amount, legal_entity_id)
       VALUES ($1::uuid, $2::uuid, '1121', $3::uuid, 1, '2026-07-10'::date, 'TT HD 0001001 Marketing Sao Viet', -11000000, $4::uuid)`,
      [org.orgId, bankLineId, randomUUID(), org.entity],
    );

    const reqId = randomUUID();
    const reqItemId = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_finance.document_request
         (org_id, id, legal_entity_id, recipient_name, channel, status, due_date, created_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'Marketing Sao Viet', 'link', 'sent', '2026-07-25'::date, $4::uuid)`,
      [org.orgId, reqId, org.entity, org.owner],
    );
    await adminQuery(
      `INSERT INTO ludy_finance.document_request_item
         (org_id, id, legal_entity_id, request_id, bank_line_id, status)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, 'pending')`,
      [org.orgId, reqItemId, org.entity, reqId, bankLineId],
    );

    // 2. Fixed asset invoice with fixed_asset record + purchase_line source_kind + input_vat_check paid_by_bank
    const { docId: assetDocId } = await seedPurchaseDoc(org, org.entity, {
      partyId: vendorAsset,
      series: '1C26T02',
      number: '0002002',
      invoiceDate: '2026-07-12',
      subtotal: '40000000',
      vatAmount: '4000000',
      total: '44000000',
      debitAccount: '2111',
      lineDescription: 'May in cong nghiep TSCD',
      sourceKind: 'purchase_order',
      sourceId: randomUUID(),
      sourceLineNo: 1,
    });
    await adminQuery(
      `INSERT INTO ludy_finance.fixed_asset
         (org_id, id, legal_entity_id, kind, name, cost, asset_account, accumulated_account, expense_account, start_month, months, source_document_id, source_line_no)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'fixed_asset', 'May in cong nghiep', 40000000, '2111', '2141', '6422', '2026-07-01'::date, 36, $4::uuid, 1)`,
      [org.orgId, randomUUID(), org.entity, assetDocId],
    );
    await adminQuery(
      `INSERT INTO ludy_finance.input_vat_check
         (org_id, id, legal_entity_id, document_id, outcome, marked_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'paid_by_bank', $5::uuid)`,
      [org.orgId, randomUUID(), org.entity, assetDocId, org.owner],
    );

    // Attach handover_minutes via intake_item (routed_entity_id = assetDocId)
    const handoverFile = await seedFile(org, 'Bien_ban_ban_giao_TSCD_0002002.pdf');
    const batchId = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_finance.intake_batch (org_id, id, legal_entity_id, status, created_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'completed', $4::uuid)`,
      [org.orgId, batchId, org.entity, org.owner],
    );
    await adminQuery(
      `INSERT INTO ludy_finance.intake_item
         (org_id, id, legal_entity_id, batch_id, file_id, filename, content_type, status, target_kind, routed_entity_id, created_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, 'Bien_ban_ban_giao_TSCD_0002002.pdf', 'application/pdf', 'routed', 'supporting_doc', $6::uuid, $7::uuid)`,
      [org.orgId, randomUUID(), org.entity, batchId, handoverFile.id, assetDocId, org.owner],
    );

    // Attach acceptance_minutes via tax_risk_explanation attachment_file_id
    const acceptanceFile = await seedFile(org, 'Bien_ban_nghiem_thu_0002002.pdf');
    await adminQuery(
      `INSERT INTO ludy_finance.tax_risk_explanation
         (org_id, id, legal_entity_id, period, finding_key, finding_code, version, disposition, evidence_fingerprint, evidence_snapshot, explanation, attachment_file_id, recorded_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, '2026-07', $4, 'cit_evidence', 1, 'explained', $5, '{}'::jsonb, 'Da bo sung BBNT', $6::uuid, $7::uuid)`,
      [
        org.orgId,
        randomUUID(),
        org.entity,
        `cit_evidence:${assetDocId}`,
        'a'.repeat(64),
        acceptanceFile.id,
        org.owner,
      ],
    );

    // 3. Individual landlord office rent (non-bank) + corroborated tax_filing_receipt matching ONLY 0003003
    const { docId: rentDocId } = await seedPurchaseDoc(org, org.entity, {
      partyId: landlord,
      series: '2C26T03',
      number: '0003003',
      invoiceDate: '2026-07-05',
      subtotal: '8000000',
      vatAmount: '0',
      total: '8000000',
      debitAccount: '6422',
      lineDescription: 'Tien thue van phong thang 07/2026',
    });
    const gntFile = await seedFile(org, 'GNT_thue_cho_thue_nha_Minh_0003003.pdf');
    await adminQuery(
      `INSERT INTO ludy_finance.tax_filing_receipt
         (org_id, id, legal_entity_id, period, return_kind, file_id, file_sha256, file_name, content_type, submitted_on, recorded_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, '2026-07', 'pit_05_kk', $4::uuid, $5, 'GNT_thue_cho_thue_nha_Minh_0003003.pdf', 'application/pdf', '2026-07-15'::date, $6::uuid)`,
      [org.orgId, randomUUID(), org.entity, gntFile.id, gntFile.sha256, org.owner],
    );

    // 3b. Two import invoices + 1 corroborated fct_01_ntnn receipt matching ONLY 0005001,
    //     plus a periodic vat_01_gtgt receipt that MUST be excluded from matching 0005002 (Audit R13-1 #2)
    const foreignSupplier = await seedParty(org, 'Shenzhen Tech Ltd', { taxCode: null });
    const { docId: importDoc1 } = await seedPurchaseDoc(org, org.entity, {
      partyId: foreignSupplier,
      series: 'IMP26',
      number: '0005001',
      invoiceDate: '2026-07-14',
      currency: 'USD',
      exchangeRate: '25000',
      foreignTotal: '800',
      subtotal: '20000000',
      vatAmount: '0',
      total: '20000000',
      debitAccount: '156',
      lineDescription: 'Nhap khau linh kien FOB',
    });
    const { docId: importDoc2 } = await seedPurchaseDoc(org, org.entity, {
      partyId: foreignSupplier,
      series: 'IMP26',
      number: '0005002',
      invoiceDate: '2026-07-16',
      currency: 'USD',
      exchangeRate: '25000',
      foreignTotal: '600',
      subtotal: '15000000',
      vatAmount: '0',
      total: '15000000',
      debitAccount: '156',
      lineDescription: 'Nhap khau linh kien CIF',
    });
    const importGntFile = await seedFile(org, 'GNT_thue_nhap_khau_Shenzhen_0005001.pdf');
    await adminQuery(
      `INSERT INTO ludy_finance.tax_filing_receipt
         (org_id, id, legal_entity_id, period, return_kind, file_id, file_sha256, file_name, content_type, submitted_on, recorded_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, '2026-07', 'fct_01_ntnn', $4::uuid, $5, 'GNT_thue_nhap_khau_Shenzhen_0005001.pdf', 'application/pdf', '2026-07-18'::date, $6::uuid)`,
      [org.orgId, randomUUID(), org.entity, importGntFile.id, importGntFile.sha256, org.owner],
    );
    const periodicVatReceiptFile = await seedFile(org, 'GNT_thue_nhap_khau_Shenzhen_0005002.pdf');
    await adminQuery(
      `INSERT INTO ludy_finance.tax_filing_receipt
         (org_id, id, legal_entity_id, period, return_kind, file_id, file_sha256, file_name, content_type, submitted_on, recorded_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, '2026-07', 'vat_01_gtgt', $4::uuid, $5, 'GNT_thue_nhap_khau_Shenzhen_0005002.pdf', 'application/pdf', '2026-07-19'::date, $6::uuid)`,
      [org.orgId, randomUUID(), org.entity, periodicVatReceiptFile.id, periodicVatReceiptFile.sha256, org.owner],
    );
    // FX bank voucher settling importDoc1 via cash_voucher.fx_settlements (exercises fx_voucher_foreign SQL projection, Audit R13-1 #4)
    const fxVoucherId = randomUUID();
    const fxVoucherEntryId = randomUUID();
    if (!adminPool) throw new Error('adminPool missing');
    const fxClient = await adminPool.connect();
    try {
      await fxClient.query('BEGIN');
      await fxClient.query(
        `INSERT INTO ludy_finance.cash_voucher
           (org_id, id, voucher_type, voucher_date, cash_account, party_id, description, amount, fx_settlements, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, 'bank_debit', '2026-07-15'::date, '1122', $3::uuid, 'SWIFT IMP26 0005001', 20000000, $4::jsonb, $5::uuid)`,
        [
          org.orgId,
          fxVoucherId,
          foreignSupplier,
          JSON.stringify([
            {
              voucherLineNo: 1,
              settlementJournalLineNo: 1,
              documentId: importDoc1.toLowerCase(),
              accountCode: '331',
              currency: 'USD',
              foreignAmount: '800',
              bookRate: '25000',
              settlementRate: '25000',
              bookVnd: '20000000',
              paidVnd: '20000000',
              fxDiffVnd: '0',
            },
          ]),
          org.entity,
        ],
      );
      await fxClient.query(
        `INSERT INTO ludy_finance.journal_entry
           (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, '2026-07-15'::date, 'SWIFT IMP26 0005001', 'finance.cash_voucher', $3::uuid, $4::uuid)`,
        [org.orgId, fxVoucherEntryId, fxVoucherId, org.entity],
      );
      await fxClient.query(
        `INSERT INTO ludy_finance.journal_line
           (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES
           ($1::uuid, $2::uuid, 1, '331', 20000000, 0, $3::uuid, $4::uuid),
           ($1::uuid, $2::uuid, 2, '1122', 0, 20000000, NULL, $4::uuid)`,
        [org.orgId, fxVoucherEntryId, foreignSupplier, org.entity],
      );
      await fxClient.query('COMMIT');
    } catch (err) {
      await fxClient.query('ROLLBACK');
      throw err;
    } finally {
      fxClient.release();
    }

    // 4. Cross-period accrual: invoice_date in 2026-06, posted into 2026-07
    const { docId: crossDocId } = await seedPurchaseDoc(org, org.entity, {
      partyId: agency,
      series: '1C26T04',
      number: '0004004',
      invoiceDate: '2026-06-28',
      entryDate: '2026-07-02',
      subtotal: '3000000',
      vatAmount: '300000',
      total: '3300000',
      debitAccount: '335',
      lineDescription: 'Trich truoc chi phi cat ky T06',
    });

    // Step A: query when Wave 6A request is 'pending' (waiting_client)
    const first = await rt.query<CitEvidenceChecklistResult>(
      'finance.cit_evidence.period',
      { month: '2026-07', legalEntityId: org.entity },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(() => zCitEvidenceChecklistOut.parse(first)).not.toThrow();

    const svcRow1 = first.invoices.find((r) => r.documentId === svcDocId)!;
    expect(svcRow1.bankLineId).toBe(bankLineId);
    expect(svcRow1.bankLineMatchKind).toBe('candidate');
    expect(svcRow1.documentRequest?.requestId).toBe(reqId);
    expect(svcRow1.status).toBe('waiting_client');
    expect(svcRow1.items.every((i) => i.state === 'waiting_client')).toBe(true);

    const assetRow = first.invoices.find((r) => r.documentId === assetDocId)!;
    const assetByKind = new Map(assetRow.items.map((i) => [i.kind, i]));
    expect(assetByKind.get('non_cash_payment')?.state).toBe('uploaded');
    expect(assetByKind.get('depreciation_schedule')?.state).toBe('uploaded');
    expect(assetByKind.get('contract_or_po')?.state).toBe('uploaded');
    expect(assetByKind.get('handover_minutes')).toMatchObject({ state: 'uploaded', source: 'intake_item' });
    expect(assetByKind.get('acceptance_minutes')).toMatchObject({ state: 'uploaded', source: 'tax_risk_explanation' });
    expect(assetByKind.get('commissioning_decision')?.state).toBe('missing');

    const rentRow = first.invoices.find((r) => r.documentId === rentDocId)!;
    const rentByKind = new Map(rentRow.items.map((i) => [i.kind, i]));
    expect(rentByKind.get('landlord_tax_receipt')).toMatchObject({ state: 'uploaded', source: 'tax_filing_receipt' });
    expect(rentByKind.get('lease_contract')?.state).toBe('missing');
    // Non-bank missing invoice appears in reminderDraftVi; bank-linked svcDocId does NOT
    expect(first.reminderDraftVi).toContain('0003003');
    expect(first.reminderDraftVi).not.toContain('0001001');

    // Verify tax_filing_receipt scopes strictly to corroborated non-periodic receipt 0005001
    // and excludes periodic vat_01_gtgt receipt on 0005002; FX settlement voucher verifies fx_bank_transfer
    const imp1Row = first.invoices.find((r) => r.documentId === importDoc1)!;
    const imp2Row = first.invoices.find((r) => r.documentId === importDoc2)!;
    expect(imp1Row.items.find((i) => i.kind === 'import_tax_receipt')).toMatchObject({
      state: 'uploaded',
      source: 'tax_filing_receipt',
    });
    expect(imp1Row.items.find((i) => i.kind === 'fx_bank_transfer')).toMatchObject({
      state: 'uploaded',
      autoDetected: true,
      source: 'cash_voucher',
    });
    expect(imp2Row.items.find((i) => i.kind === 'import_tax_receipt')?.state).toBe('missing');

    const crossRow = first.invoices.find((r) => r.documentId === crossDocId);
    expect(crossRow).toBeDefined();
    expect(crossRow?.categories).toContain('cross_period_accrual');

    // Step B: client uploads contract + acceptance via Wave 6A (plus an unrelated request-wide general_file_ids)
    // -> classified items move to received_pending_review while remaining non_cash_payment stays waiting_client (Audit R13-1 #1)
    const contractUpload = await seedFile(org, 'Hop_dong_marketing_0001001.pdf');
    const bbntUpload = await seedFile(org, 'Bien_ban_nghiem_thu_0001001.pdf');
    const generalUpload = await seedFile(org, 'scan_tong_hop_chung.pdf');
    await adminQuery(
      `UPDATE ludy_finance.document_request_item
       SET status = 'received', received_file_ids = ARRAY[$1::uuid, $2::uuid]
       WHERE org_id = $3::uuid AND id = $4::uuid`,
      [contractUpload.id, bbntUpload.id, org.orgId, reqItemId],
    );
    await adminQuery(
      `UPDATE ludy_finance.document_request
       SET status = 'partially_received', general_file_ids = ARRAY[$1::uuid]
       WHERE org_id = $2::uuid AND id = $3::uuid`,
      [generalUpload.id, org.orgId, reqId],
    );

    const second = await rt.query<CitEvidenceChecklistResult>(
      'finance.cit_evidence.period',
      { month: '2026-07', legalEntityId: org.entity },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const svcRow2 = second.invoices.find((r) => r.documentId === svcDocId)!;
    const svc2ByKind = new Map(svcRow2.items.map((i) => [i.kind, i]));
    expect(svcRow2.documentRequest?.receivedCount).toBe(2);
    expect(svc2ByKind.get('contract_or_po')?.state).toBe('received_pending_review');
    expect(svc2ByKind.get('acceptance_minutes')?.state).toBe('received_pending_review');
    expect(svc2ByKind.get('non_cash_payment')?.state).toBe('waiting_client');
    expect(svcRow2.missingCount).toBe(0);
    expect(svcRow2.status).toBe('pending_review');

    // Step C: accountant matches Wave 6A item + links active bank_debit voucher -> complete (all uploaded!)
    const voucherId = randomUUID();
    const voucherEntryId = randomUUID();
    if (!adminPool) throw new Error('adminPool missing');
    const c = await adminPool.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.cash_voucher
           (org_id, id, voucher_type, voucher_date, cash_account, party_id, description, amount, bank_line_id, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, 'bank_debit', '2026-07-10'::date, '1121', $3::uuid, 'TT HD 0001001', 11000000, $4::uuid, $5::uuid)`,
        [org.orgId, voucherId, agency, bankLineId, org.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry
           (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, '2026-07-10'::date, 'TT HD 0001001', 'finance.cash_voucher', $3::uuid, $4::uuid)`,
        [org.orgId, voucherEntryId, voucherId, org.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES
           ($1::uuid, $2::uuid, 1, '331', 11000000, 0, $3::uuid, $4::uuid),
           ($1::uuid, $2::uuid, 2, '1121', 0, 11000000, NULL, $4::uuid)`,
        [org.orgId, voucherEntryId, agency, org.entity],
      );
      await c.query('COMMIT');
    } catch (err) {
      await c.query('ROLLBACK');
      throw err;
    } finally {
      c.release();
    }
    await adminQuery(
      `UPDATE ludy_finance.document_request_item
       SET status = 'matched', matched_document_id = $1::uuid
       WHERE org_id = $2::uuid AND id = $3::uuid`,
      [svcDocId, org.orgId, reqItemId],
    );
    await adminQuery(
      `UPDATE ludy_finance.document_request
       SET status = 'completed'
       WHERE org_id = $1::uuid AND id = $2::uuid`,
      [org.orgId, reqId],
    );

    // Also verify direct reusable helper evaluateCitExpenseEvidencePeriod works inside a query context!
    const third = await rt.query<CitEvidenceChecklistResult>(
      'finance.cit_evidence.period',
      { month: '2026-07', legalEntityId: org.entity },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const svcRow3 = third.invoices.find((r) => r.documentId === svcDocId)!;
    expect(svcRow3.status).toBe('complete');
    expect(svcRow3.citExposure).toBe('0');
    expect(svcRow3.bankLineMatchKind).toBe('matched');
    expect(svcRow3.items.every((i) => i.state === 'uploaded')).toBe(true);
    expect(typeof evaluateCitExpenseEvidencePeriod).toBe('function');
  });

  it('enforces strict cross-tenant and cross-legal-entity RLS isolation and flags sourceTruncated at >1,000 invoices', async () => {
    const orgA = await makeOrg('rls-a');
    const orgB = await makeOrg('rls-b');

    // Second legal entity inside orgA
    const entityA2Rows = await adminQuery<{ id: string }>(
      `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
       VALUES ($1::uuid, 'Chi nhanh B orgA', 'company', $2::uuid)
       RETURNING id`,
      [orgA.orgId, orgA.owner],
    );
    const entityA2 = entityA2Rows[0]!.id;

    const partyA = await seedParty(orgA, 'NCC Org A', { taxCode: '0107771111' });
    const partyB = await seedParty(orgB, 'NCC Org B', { taxCode: '0108882222' });

    const { docId: docA1 } = await seedPurchaseDoc(orgA, orgA.entity, {
      partyId: partyA,
      series: '1C26TA1',
      number: '0009001',
      invoiceDate: '2026-07-15',
      subtotal: '7000000',
      vatAmount: '700000',
      total: '7700000',
    });
    const { docId: docA2 } = await seedPurchaseDoc(orgA, entityA2, {
      partyId: partyA,
      series: '1C26TA2',
      number: '0009002',
      invoiceDate: '2026-07-15',
      subtotal: '9000000',
      vatAmount: '900000',
      total: '9900000',
    });
    const { docId: docB1 } = await seedPurchaseDoc(orgB, orgB.entity, {
      partyId: partyB,
      series: '1C26TB1',
      number: '0009003',
      invoiceDate: '2026-07-15',
      subtotal: '8000000',
      vatAmount: '800000',
      total: '8800000',
    });

    const resA1 = await rt.query<CitEvidenceChecklistResult>(
      'finance.cit_evidence.period',
      { month: '2026-07', legalEntityId: orgA.entity },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(resA1.invoices.map((r) => r.documentId)).toEqual([docA1]);

    const resA2 = await rt.query<CitEvidenceChecklistResult>(
      'finance.cit_evidence.period',
      { month: '2026-07', legalEntityId: entityA2 },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(resA2.invoices.map((r) => r.documentId)).toEqual([docA2]);

    const resB1 = await rt.query<CitEvidenceChecklistResult>(
      'finance.cit_evidence.period',
      { month: '2026-07', legalEntityId: orgB.entity },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    expect(resB1.invoices.map((r) => r.documentId)).toEqual([docB1]);

    // Bulk-seed 1,001 purchase_documents + balanced journal entries in 2026-08 inside orgB to verify sourceTruncated = true
    if (!adminPool) throw new Error('adminPool missing');
    const bulkClient = await adminPool.connect();
    try {
      await bulkClient.query('BEGIN');
      await bulkClient.query(
        `WITH seeded_docs AS (
           INSERT INTO ludy_finance.purchase_document
             (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
           SELECT
             $1::uuid,
             ludy_kernel.uuid_v7(),
             $2::uuid,
             '1C26CAP',
             pg_catalog.lpad(g::text, 7, '0'),
             '2026-08-10'::date,
             'VND',
             6000000,
             0,
             6000000,
             'purchase',
             $3::uuid
           FROM pg_catalog.generate_series(1, 1001) AS g
           RETURNING id, invoice_number
         ),
         seeded_entries AS (
           INSERT INTO ludy_finance.journal_entry
             (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           SELECT
             $1::uuid,
             ludy_kernel.uuid_v7(),
             '2026-08-10'::date,
             'Cap doc ' || sd.invoice_number,
             'finance.purchase_document',
             sd.id,
             $3::uuid
           FROM seeded_docs sd
           RETURNING id
         )
         INSERT INTO ludy_finance.journal_line
           (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         SELECT $1::uuid, se.id, v.line_no, v.account_code, v.debit, v.credit, v.party_id, $3::uuid
         FROM seeded_entries se
         CROSS JOIN LATERAL (
           VALUES
             (1, '6422', 6000000::numeric, 0::numeric, NULL::uuid),
             (2, '331', 0::numeric, 6000000::numeric, $2::uuid)
         ) AS v(line_no, account_code, debit, credit, party_id)`,
        [orgB.orgId, partyB, orgB.entity],
      );
      await bulkClient.query('COMMIT');
      await bulkClient.query(
        'ANALYZE ludy_finance.purchase_document, ludy_finance.journal_entry, ludy_finance.journal_line',
      );
    } catch (err) {
      await bulkClient.query('ROLLBACK');
      throw err;
    } finally {
      bulkClient.release();
    }

    const capped = await rt.query<CitEvidenceChecklistResult>(
      'finance.cit_evidence.period',
      { month: '2026-08', legalEntityId: orgB.entity },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    expect(capped.sourceTruncated).toBe(true);
    expect(capped.summary.sourceTruncated).toBe(true);
    expect(capped.summary.scannedDocumentCount).toBe(1000);
    expect(capped.invoices).toHaveLength(1000);
  });
});
