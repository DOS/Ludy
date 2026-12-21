// SPDX-License-Identifier: AGPL-3.0-only
// Global Multi-Currency Slice 4 (#11185, Refs #11177) E2E PostgreSQL 17 proof:
// - Global USD org starts with Finance enabled (scoped FINANCE_REQUIRES_VND lift),
// - Posts USD opening balance with cents, USD employee advance (TK 141), USD domestic invoice,
//   EUR and VND foreign invoices with 2-decimal FX settlement gain (515) & loss (635),
// - Renders balanced Trial Balance and B01/B02/B03 Financial Statements in USD,
// - Enforces DB triggers against direct SQL bypass (including superuser / ENABLE ALWAYS TRIGGER)
//   on purchase_document, employee_advance, and cash_voucher.fx_settlements,
// - Preserves unchanged Vietnam ('vn') org invariants (VN_PACK_REQUIRES_VND, AMOUNT_SCALE, VND checks).
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import type { ExtractClient } from '@ludy/extract-contract';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { EmployeeAdvanceView, OpenForeignInvoice } from '@ludy/kernel-contract';
import { Runtime, fileKey, sha256Hex, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import {
  extractAndPropose,
  financeCommands,
  financeQueries,
  type FinancialStatements,
  type LedgerReport,
} from '@ludy/mod-finance';
import { contextToken } from './context-token.ts';
import { inProcessExtract } from './extract-service.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const FIXTURE = readFileSync(new URL('../../extract/test/fixtures/einvoice-basic.xml', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

class MemoryStore implements BlobStore {
  private readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new Error('missing blob');
    return b;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

suite('Global Multi-Currency Slice 4: USD Global org E2E & DB triggers (#11185)', () => {
  const dbName = `ludy_test_global_fin_s4_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let workerRt: Runtime;
  let extract: ExtractClient;
  const store = new MemoryStore();

  let ownerId = '';
  let adminUserId = '';
  let memberId = '';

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

  const invoiceXml = (opts: { num: string; currency: string; rate: string; date: string; scaledDown?: boolean }) => {
    let xml = FIXTURE.toString('utf8')
      .replace('<SHDon>1234</SHDon>', `<SHDon>${opts.num}</SHDon>`)
      .replace('<NLap>2026-09-15</NLap>', `<NLap>${opts.date}</NLap>`)
      .replace('<DVTTe>VND</DVTTe>', `<DVTTe>${opts.currency}</DVTTe>`)
      .replace('<TGia>1</TGia>', `<TGia>${opts.rate}</TGia>`);
    if (opts.scaledDown) {
      xml = xml
        .replace('<DGia>1000000</DGia><ThTien>1000000</ThTien>', '<DGia>100</DGia><ThTien>100</ThTien>')
        .replace('<DGia>500000</DGia><ThTien>1000000</ThTien>', '<DGia>50</DGia><ThTien>100</ThTien>')
        .replace('<ThTien>200000</ThTien>', '<ThTien>20</ThTien>')
        .replaceAll('<ThTien>1800000</ThTien>', '<ThTien>180</ThTien>')
        .replace('<TThue>180000</TThue>', '<TThue>18</TThue>')
        .replace('<TgTCThue>1800000</TgTCThue>', '<TgTCThue>180</TgTCThue>')
        .replace('<TgTThue>180000</TgTThue>', '<TgTThue>18</TgTThue>')
        .replace('<TgTTTBSo>1980000</TgTTTBSo>', '<TgTTTBSo>198</TgTTTBSo>');
    }
    return new TextEncoder().encode(xml);
  };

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

    const worker = new URL(adminUrl);
    worker.username = 'ludy_worker';
    worker.password = 'test-worker-pw';

    pool = createPool({ connectionString: appUrl, max: 4 });
    workerPool = createPool({ connectionString: worker.toString(), max: 2 });
    db = createDb(pool);
    const workerDb = createDb(workerPool);

    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
    extract = inProcessExtract();

    ownerId = await upsertIdentity(db, { issuer: 'test', subject: 's4-owner', email: 'owner@s4-global.test', name: 'Owner' });
    adminUserId = await upsertIdentity(db, { issuer: 'test', subject: 's4-admin', email: 'admin@s4-global.test', name: 'Admin' });
    memberId = await upsertIdentity(db, { issuer: 'test', subject: 's4-member', email: 'member@s4-global.test', name: 'Member' });
  });

  afterAll(async () => {
    await pool?.end().catch(() => {});
    await workerPool?.end().catch(() => {});
    if (adminUrl) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
      await root.end();
    }
  });

  it('runs end-to-end USD Global accounting: opening balance, USD/EUR/VND invoices, 2-decimal FX gain/loss, employee advance, and balanced statements', async () => {
    const usOrg = await createOrg(rt, asMfa(ownerId), 'Acme Global USD', randomUUID(), 'team', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    const orgId = usOrg.orgId;
    const employeePartyId = randomUUID();

    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')`,
        [orgId, adminUserId, memberId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'person', 'Alice Employee')`,
        [orgId, employeePartyId],
      );
    });

    const entityId = await withAdmin(
      async (c) =>
        (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]))
          .rows[0]?.id as string,
    );

    // 1. USD Opening Balance with cents
    const opening = await rt.execute<{ journalEntryId: string; lines: number }>(
      'finance.opening_balance.post',
      {
        asOf: '2025-12-31',
        rows: [
          { rowNo: 1, accountCode: '1111', accountName: '', debit: '2500.25', credit: '' },
          { rowNo: 2, accountCode: '1121', accountName: '', debit: '10000.50', credit: '' },
          { rowNo: 3, accountCode: '411', accountName: '', debit: '', credit: '12500.75' },
        ],
      },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    expect(opening.lines).toBe(3);

    // 2. USD Employee Advance with cents
    const advance = await rt.execute<EmployeeAdvanceView>(
      'finance.advance_request.create',
      {
        partyId: employeePartyId,
        advanceDate: '2026-10-01',
        dueDate: '2026-10-20',
        amount: '450.75',
        payoutAccount: '1111',
        purpose: 'Client trip to Austin',
      },
      { actor: asMfa(memberId), orgId, idempotencyKey: randomUUID() },
    );
    expect(advance.currency).toBe('USD');
    expect(advance.amount).toBe('450.75');

    const { proposalId: advPropId } = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.advance_request.approve', input: { advanceId: advance.id } },
      { actor: asMfa(memberId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.proposal.approve',
      { id: advPropId, revision: 1 },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );

    const advRow = await withAdmin(
      async (c) =>
        (await c.query<{ currency: string; amount: string; status: string }>(
          'SELECT currency, amount::text, status FROM ludy_finance.employee_advance WHERE org_id = $1 AND id = $2',
          [orgId, advance.id],
        )).rows[0],
    );
    expect(advRow).toEqual({ currency: 'USD', amount: '450.7500', status: 'disbursed' });

    // Helper to ingest, optionally enter book-currency exchangeRate (non-VND orgs do not auto-apply XML <TGia>), & approve
    const recordInvoice = async (filename: string, bytes: Uint8Array, enteredRate?: string) => {
      const sha256 = sha256Hex(bytes);
      const storageKey = fileKey(orgId, sha256);
      const generation = await store.put(storageKey, bytes);
      const { fileId } = await rt.execute<{ fileId: string }>(
        'kernel.file.ingest',
        { filename, contentType: 'application/xml', sizeBytes: bytes.byteLength, sha256, storageKey, generation, source: 'upload' },
        { actor: asMfa(ownerId), orgId },
      );
      const prop = await extractAndPropose(
        { runtime: workerRt, store, extractor: null, extract, today: () => '2026-10-10' },
        orgId,
        fileId,
      );
      expect(prop.proposalId).toBeTruthy();
      const proposalId = prop.proposalId as string;
      let revision = 1;
      if (enteredRate !== undefined) {
        const edited = await rt.execute<{ revision: number }>(
          'kernel.proposal.edit',
          { id: proposalId, revision, exchangeRate: enteredRate },
          { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
        );
        revision = edited.revision;
      }
      return rt.execute<{ documentId: string; journalEntryId: string }>(
        'kernel.proposal.approve',
        { id: proposalId, revision, acceptUnverifiedSignature: true },
        { actor: asMfa(adminUserId), orgId, idempotencyKey: randomUUID() },
      );
    };

    // 3. USD domestic purchase invoice (base currency -> exchange_rate IS NULL)
    const usdDoc = await recordInvoice('usd-dom.xml', invoiceXml({ num: '4001', currency: 'USD', rate: '1', date: '2026-10-02', scaledDown: true }));
    const usdDbDoc = await withAdmin(
      async (c) =>
        (await c.query<{ currency: string; exchange_rate: string | null; total: string; party_id: string }>(
          'SELECT currency, exchange_rate::text, total::text, party_id FROM ludy_finance.purchase_document WHERE org_id = $1 AND id = $2',
          [orgId, usdDoc.documentId],
        )).rows[0],
    );
    expect(usdDbDoc).toMatchObject({ currency: 'USD', exchange_rate: null, total: '198.0000' });
    const vendorId = usdDbDoc!.party_id;

    // 4. EUR foreign purchase invoice (198 EUR @ 1.10 = 217.80 USD) + 2-decimal partial loss (635) & final gain (515)
    const eurDoc = await recordInvoice('eur-fx.xml', invoiceXml({ num: '4002', currency: 'EUR', rate: '1.1', date: '2026-10-03', scaledDown: true }), '1.1');
    const eurDbDoc = await withAdmin(
      async (c) =>
        (await c.query<{ currency: string; exchange_rate: string; foreign_total: string; total: string }>(
          'SELECT currency, exchange_rate::text, foreign_total::text, total::text FROM ludy_finance.purchase_document WHERE org_id = $1 AND id = $2',
          [orgId, eurDoc.documentId],
        )).rows[0],
    );
    expect(eurDbDoc).toEqual({
      currency: 'EUR',
      exchange_rate: '1.1000000000',
      foreign_total: '198.0000',
      total: '217.8000',
    });

    const settleVoucher = async (input: Record<string, unknown>) => {
      const { proposalId } = await rt.execute<{ proposalId: string }>(
        'kernel.proposal.request',
        { command: 'finance.voucher.record', input },
        { actor: asMfa(memberId), orgId, idempotencyKey: randomUUID() },
      );
      return rt.execute<{ voucherId: string; journalEntryId: string }>(
        'kernel.proposal.approve',
        { id: proposalId, revision: 1 },
        { actor: asMfa(adminUserId), orgId, idempotencyKey: randomUUID() },
      );
    };

    // Partial EUR settlement: 100 EUR @ 1.1235 -> paid 112.35 USD, book 110.00 USD -> 635 FX loss = 2.35 USD
    const eurPart1 = await settleVoucher({
      type: 'bank_debit',
      date: '2026-10-05',
      cashAccount: '1121',
      partyId: vendorId,
      description: 'Partial EUR invoice settlement',
      lines: [{ account: '331', amount: '112.35', fxSettlement: { documentId: eurDoc.documentId, foreignAmount: '100', exchangeRate: '1.1235' } }],
    });
    const eurPart1Lines = await withAdmin(
      async (c) =>
        (await c.query<{ account_code: string; debit: string; credit: string }>(
          'SELECT account_code, debit::text, credit::text FROM ludy_finance.journal_line WHERE org_id = $1 AND entry_id = $2 ORDER BY line_no',
          [orgId, eurPart1.journalEntryId],
        )).rows,
    );
    expect(eurPart1Lines).toEqual([
      { account_code: '331', debit: '110.0000', credit: '0.0000' },
      { account_code: '635', debit: '2.3500', credit: '0.0000' },
      { account_code: '1121', debit: '0.0000', credit: '112.3500' },
    ]);

    // Final EUR settlement: 98 EUR @ 1.085 -> paid 106.33 USD, book 107.80 USD -> 515 FX gain = 1.47 USD
    const eurPart2 = await settleVoucher({
      type: 'bank_debit',
      date: '2026-10-06',
      cashAccount: '1121',
      partyId: vendorId,
      description: 'Final EUR invoice settlement',
      lines: [{ account: '331', amount: '106.33', fxSettlement: { documentId: eurDoc.documentId, foreignAmount: '98', exchangeRate: '1.085' } }],
    });
    const eurPart2Lines = await withAdmin(
      async (c) =>
        (await c.query<{ account_code: string; debit: string; credit: string }>(
          'SELECT account_code, debit::text, credit::text FROM ludy_finance.journal_line WHERE org_id = $1 AND entry_id = $2 ORDER BY line_no',
          [orgId, eurPart2.journalEntryId],
        )).rows,
    );
    expect(eurPart2Lines).toEqual([
      { account_code: '331', debit: '107.8000', credit: '0.0000' },
      { account_code: '515', debit: '0.0000', credit: '1.4700' },
      { account_code: '1121', debit: '0.0000', credit: '106.3300' },
    ]);

    // 5. VND foreign purchase invoice in USD Global org (1,980,000 VND @ 0.00004 = 79.20 USD) + FX settlement
    const vndDoc = await recordInvoice('vnd-fx.xml', invoiceXml({ num: '4003', currency: 'VND', rate: '0.00004', date: '2026-10-07' }), '0.00004');
    const vndDbDoc = await withAdmin(
      async (c) =>
        (await c.query<{ currency: string; exchange_rate: string; foreign_total: string; total: string }>(
          'SELECT currency, exchange_rate::text, foreign_total::text, total::text FROM ludy_finance.purchase_document WHERE org_id = $1 AND id = $2',
          [orgId, vndDoc.documentId],
        )).rows[0],
    );
    expect(vndDbDoc).toEqual({
      currency: 'VND',
      exchange_rate: '0.0000400000',
      foreign_total: '1980000.0000',
      total: '79.2000',
    });

    // Full VND settlement: 1,980,000 VND @ 0.000041 -> paid 81.18 USD, book 79.20 USD -> 635 FX loss = 1.98 USD
    const vndSettled = await settleVoucher({
      type: 'bank_debit',
      date: '2026-10-08',
      cashAccount: '1121',
      partyId: vendorId,
      description: 'Full VND foreign invoice settlement in USD org',
      lines: [{ account: '331', amount: '81.18', fxSettlement: { documentId: vndDoc.documentId, foreignAmount: '1980000', exchangeRate: '0.000041' } }],
    });
    const vndSettledLines = await withAdmin(
      async (c) =>
        (await c.query<{ account_code: string; debit: string; credit: string }>(
          'SELECT account_code, debit::text, credit::text FROM ludy_finance.journal_line WHERE org_id = $1 AND entry_id = $2 ORDER BY line_no',
          [orgId, vndSettled.journalEntryId],
        )).rows,
    );
    expect(vndSettledLines).toEqual([
      { account_code: '331', debit: '79.2000', credit: '0.0000' },
      { account_code: '635', debit: '1.9800', credit: '0.0000' },
      { account_code: '1121', debit: '0.0000', credit: '81.1800' },
    ]);

    const openForeign = await rt.query<OpenForeignInvoice[]>(
      'finance.vouchers.open_foreign_invoices',
      { partyId: vendorId, direction: 'purchase' },
      { actor: asMfa(ownerId), orgId },
    );
    expect(openForeign).toEqual([]);

    // 6. Balanced Trial Balance & Financial Statements (B01 / B02 / B03) in USD
    const ledger = await rt.query<LedgerReport>(
      'finance.ledger.period',
      { period: '2026-10', legalEntityId: entityId },
      { actor: asMfa(ownerId), orgId },
    );
    expect(ledger.trialBalance.balanced).toBe(true);

    // Close P&L accounts (5xx/6xx) through 911 to 4212 in USD so TT133 B01 balances with zero unmapped accounts
    // while B02 continues to report period P&L (B02 ignores closing entries touching 911).
    const pnlBalances = await withAdmin(
      async (c) =>
        (await c.query<{ account_code: string; net: string }>(
          `SELECT account_code, (sum(debit) - sum(credit))::text AS net
             FROM ludy_finance.journal_line
            WHERE org_id = $1 AND legal_entity_id = $2 AND left(account_code, 1) IN ('5', '6', '7', '8')
            GROUP BY account_code
           HAVING sum(debit) <> sum(credit)
            ORDER BY account_code`,
          [orgId, entityId],
        )).rows,
    );
    expect(pnlBalances.length).toBeGreaterThan(0);
    let netPnl = money(0);
    const closeLines: Array<{ account: string; debit: string; credit: string }> = [];
    for (const row of pnlBalances) {
      const n = money(row.net);
      netPnl = netPnl.plus(n);
      if (n.isPositive()) {
        closeLines.push({ account: row.account_code, debit: '0', credit: n.toFixed(2) });
      } else {
        closeLines.push({ account: row.account_code, debit: n.abs().toFixed(2), credit: '0' });
      }
    }
    if (netPnl.isPositive()) {
      closeLines.push({ account: '911', debit: netPnl.toFixed(2), credit: '0' });
      closeLines.push({ account: '911', debit: '0', credit: netPnl.toFixed(2) });
      closeLines.push({ account: '4212', debit: netPnl.toFixed(2), credit: '0' });
    } else if (netPnl.isNegative()) {
      const absNet = netPnl.abs().toFixed(2);
      closeLines.push({ account: '911', debit: '0', credit: absNet });
      closeLines.push({ account: '911', debit: absNet, credit: '0' });
      closeLines.push({ account: '4212', debit: '0', credit: absNet });
    }
    const { proposalId: closePropId } = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.journal_voucher.record',
        input: {
          date: '2026-10-31',
          description: 'Close USD P&L to retained earnings via 911',
          legalEntityId: entityId,
          lines: closeLines,
        },
      },
      { actor: asMfa(memberId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.proposal.approve',
      { id: closePropId, revision: 1 },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );

    const statements = await rt.query<FinancialStatements>(
      'finance.statements.period',
      { period: '2026-10', legalEntityId: entityId },
      { actor: asMfa(ownerId), orgId },
    );
    expect(statements.currency).toBe('USD');
    expect(statements.b01.balanced).toBe(true);
    expect(statements.b01.unmapped).toEqual([]);
    expect(statements.b02.lines.length).toBeGreaterThan(0);
    expect(statements.b03).toBeDefined();
  });

  it('blocks direct SQL trigger bypasses on USD Global org and preserves Vietnam vn org invariants', async () => {
    const usOrg = await createOrg(rt, asMfa(ownerId), 'Trigger Guard USD', randomUUID(), 'team', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    const vnOrg = await createOrg(rt, asMfa(ownerId), 'Vietnam Guard VN', randomUUID());

    const usParty = randomUUID();
    const vnParty = randomUUID();
    let usEntity = '';
    let vnEntity = '';

    await withAdmin(async (c) => {
      usEntity = (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [usOrg.orgId])).rows[0]!.id;
      vnEntity = (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [vnOrg.orgId])).rows[0]!.id;
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', 'US Vendor'), ($3, $4, 'organization', 'VN Vendor')`, [
        usOrg.orgId, usParty, vnOrg.orgId, vnParty,
      ]);
    });

    // Direct SQL (superuser) bypass attempts on purchase_document for USD org
    await expect(
      withAdmin((c) =>
        c.query(
          `INSERT INTO ludy_finance.purchase_document (org_id, party_id, invoice_number, invoice_date, currency, exchange_rate, exchange_rate_source, foreign_subtotal, foreign_vat_amount, foreign_total, subtotal, vat_amount, total)
           VALUES ($1, $2, 'BYP-USD', '2026-10-01', 'USD', 1.1, 'entered', 100, 10, 110, 110, 11, 121)`,
          [usOrg.orgId, usParty],
        ),
      ),
    ).rejects.toThrow(/purchase_document_foreign_amounts/);

    for (const foreignCurrency of ['EUR', 'VND']) {
      await expect(
        withAdmin((c) =>
          c.query(
            `INSERT INTO ludy_finance.purchase_document (org_id, party_id, invoice_number, invoice_date, currency, exchange_rate, subtotal, vat_amount, total)
             VALUES ($1, $2, $3, '2026-10-01', $4, NULL, 100, 10, 110)`,
            [usOrg.orgId, usParty, `BYP-${foreignCurrency}`, foreignCurrency],
          ),
        ),
      ).rejects.toThrow(/purchase_document_foreign_amounts/);
    }

    // Direct SQL (superuser) bypass attempts on employee_advance currency mismatch
    await expect(
      withAdmin((c) =>
        c.query(
          `INSERT INTO ludy_finance.employee_advance (org_id, legal_entity_id, party_id, advance_date, amount, currency, payout_account, purpose)
           VALUES ($1, $2, $3, '2026-10-01', 100, 'VND', '1111', 'Wrong currency on USD org')`,
          [usOrg.orgId, usEntity, usParty],
        ),
      ),
    ).rejects.toThrow(/employee_advance_currency_mismatch/);

    await expect(
      withAdmin((c) =>
        c.query(
          `INSERT INTO ludy_finance.employee_advance (org_id, legal_entity_id, party_id, advance_date, amount, currency, payout_account, purpose)
           VALUES ($1, $2, $3, '2026-10-01', 100, 'USD', '1111', 'Wrong currency on VN org')`,
          [vnOrg.orgId, vnEntity, vnParty],
        ),
      ),
    ).rejects.toThrow(/employee_advance_currency_mismatch/);

    // Direct SQL bypass on cash_voucher.fx_settlements: base currency USD rejected as foreign currency
    await expect(
      withAdmin((c) =>
        c.query(
          `INSERT INTO ludy_finance.cash_voucher (org_id, legal_entity_id, voucher_type, voucher_date, cash_account, party_id, amount, description, fx_settlements)
           VALUES ($1, $2, 'bank_debit', '2026-10-05', '1121', $3, 100.00, 'Bad FX currency', $4::jsonb)`,
          [
            usOrg.orgId,
            usEntity,
            usParty,
            JSON.stringify([
              {
                voucherLineNo: 1,
                settlementJournalLineNo: 1,
                documentId: randomUUID(),
                accountCode: '331',
                currency: 'USD',
                foreignAmount: '100',
                bookRate: '1',
                settlementRate: '1',
                bookVnd: '100',
                paidVnd: '100',
                fxDiffVnd: '0',
              },
            ]),
          ],
        ),
      ),
    ).rejects.toThrow(/invalid foreign currency USD in fx_settlements/);

    // Direct SQL bypass on cash_voucher.fx_settlements: 0-decimal rounding rejected for 2-decimal USD org
    await expect(
      withAdmin((c) =>
        c.query(
          `INSERT INTO ludy_finance.cash_voucher (org_id, legal_entity_id, voucher_type, voucher_date, cash_account, party_id, amount, description, fx_settlements)
           VALUES ($1, $2, 'bank_debit', '2026-10-05', '1121', $3, 112.00, 'Bad FX rounding', $4::jsonb)`,
          [
            usOrg.orgId,
            usEntity,
            usParty,
            JSON.stringify([
              {
                voucherLineNo: 1,
                settlementJournalLineNo: 1,
                documentId: randomUUID(),
                accountCode: '331',
                currency: 'EUR',
                foreignAmount: '100',
                bookRate: '1.1',
                settlementRate: '1.1235',
                bookVnd: '110',
                paidVnd: '112',
                fxDiffVnd: '2',
              },
            ]),
          ],
        ),
      ),
    ).rejects.toThrow(/paidVnd 112\.0000 does not match foreignAmount \* settlementRate/);

    // Vietnam 'vn' org invariants remain intact:
    // (a) VND-only marketplace posting paths refuse USD Global orgs
    await expect(
      rt.execute(
        'finance.marketplace_settlement.prepare',
        { settlementId: randomUUID() },
        { actor: asMfa(ownerId), orgId: usOrg.orgId },
      ),
    ).rejects.toMatchObject({ code: 'MARKETPLACE_REQUIRES_VND', status: 422 });

    await expect(
      rt.execute(
        'finance.marketplace_payout.prepare',
        { settlementId: randomUUID(), bankLineId: randomUUID() },
        { actor: asMfa(ownerId), orgId: usOrg.orgId },
      ),
    ).rejects.toMatchObject({ code: 'MARKETPLACE_REQUIRES_VND', status: 422 });

    // (b) VN_PACK_REQUIRES_VND enforced on set_locale
    await expect(
      rt.execute('kernel.org.set_locale', { localizationPack: 'vn' }, { actor: asMfa(ownerId), orgId: usOrg.orgId }),
    ).rejects.toMatchObject({ code: 'VN_PACK_REQUIRES_VND', status: 422 });

    // (b) AMOUNT_SCALE enforced: fractional VND fails on VN org, 3-decimal USD fails on USD org
    await expect(
      withClient(appUrl, async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [vnOrg.orgId, contextToken(ownerId, vnOrg.orgId)]);
          await c.query(
            `SELECT ludy_finance.post_journal_entry('2026-10-01', 'fractional vnd', 'test.scale', $1::uuid, $2::jsonb)`,
            [
              randomUUID(),
              JSON.stringify([
                { line_no: 1, account_code: '6422', debit: '100.50', credit: '0' },
                { line_no: 2, account_code: '331', debit: '0', credit: '100.50' },
              ]),
            ],
          );
          await c.query('COMMIT');
        } catch (err) {
          await c.query('ROLLBACK').catch(() => {});
          throw err;
        }
      }),
    ).rejects.toThrow(/AMOUNT_SCALE/);

    await expect(
      withClient(appUrl, async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [usOrg.orgId, contextToken(ownerId, usOrg.orgId)]);
          await c.query(
            `SELECT ludy_finance.post_journal_entry('2026-10-01', '3-decimal usd', 'test.scale', $1::uuid, $2::jsonb)`,
            [
              randomUUID(),
              JSON.stringify([
                { line_no: 1, account_code: '6422', debit: '100.125', credit: '0' },
                { line_no: 2, account_code: '331', debit: '0', credit: '100.125' },
              ]),
            ],
          );
          await c.query('COMMIT');
        } catch (err) {
          await c.query('ROLLBACK').catch(() => {});
          throw err;
        }
      }),
    ).rejects.toThrow(/AMOUNT_SCALE/);
  });
});
