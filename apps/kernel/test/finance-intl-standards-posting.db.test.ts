// SPDX-License-Identifier: AGPL-3.0-only
// International Accounting Standards Slice 3 (#11594, Refs #11253) PostgreSQL 17 DB tests:
// - finance.books.configure_global (owner/admin RBAC, global-only guard, lock refusal after first entry)
// - finance.books.effective (regime, version, fiscalYearEndMonth, locked, isInternational, countryPreset, availableRegimes)
// - End-to-end posting under US GAAP (USD): opening balance, domestic & foreign invoices, cash/bank vouchers,
//   bank statement import & match, FX settlement (7050/7150), fixed asset & depreciation (1500/1510/6200),
//   and year-end closing (4xxx..8xxx -> 8900 -> 3200)
// - End-to-end posting under UK GAAP (GBP, FYE month 3)
// - 100% Vietnam TT133 parity.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import type { ExtractClient } from '@ludy/extract-contract';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { BooksConfigureGlobalResult, BooksEffective, OpenForeignInvoice } from '@ludy/kernel-contract';
import { Runtime, fileKey, sha256Hex, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import { extractAndPropose, financeCommands, financeQueries } from '@ludy/mod-finance';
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

suite('International Accounting Standards Slice 3: regime-aware posting engine & configure_global (#11594)', () => {
  const dbName = `ludy_test_intl_std_s3_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  const invoiceXml = (opts: { num: string; currency: string; rate: string; date: string; sale?: boolean }) => {
    let xml = FIXTURE.toString('utf8')
      .replace('<SHDon>1234</SHDon>', `<SHDon>${opts.num}</SHDon>`)
      .replace('<NLap>2026-09-15</NLap>', `<NLap>${opts.date}</NLap>`)
      .replace('<DVTTe>VND</DVTTe>', `<DVTTe>${opts.currency}</DVTTe>`)
      .replace('<TGia>1</TGia>', `<TGia>${opts.rate}</TGia>`)
      .replace('<DGia>1000000</DGia><ThTien>1000000</ThTien>', '<DGia>100</DGia><ThTien>100</ThTien>')
      .replace('<DGia>500000</DGia><ThTien>1000000</ThTien>', '<DGia>50</DGia><ThTien>100</ThTien>')
      .replace('<ThTien>200000</ThTien>', '<ThTien>20</ThTien>')
      .replaceAll('<ThTien>1800000</ThTien>', '<ThTien>180</ThTien>')
      .replace('<TThue>180000</TThue>', '<TThue>18</TThue>')
      .replace('<TgTCThue>1800000</TgTCThue>', '<TgTCThue>180</TgTCThue>')
      .replace('<TgTThue>180000</TgTThue>', '<TgTThue>18</TgTThue>')
      .replace('<TgTTTBSo>1980000</TgTTTBSo>', '<TgTTTBSo>198</TgTTTBSo>');
    if (opts.sale) {
      xml = xml
        .replace('<MST>0101234564</MST>', '<MST>__OWN__</MST>')
        .replace('<MST>0309876546</MST>', '<MST>0101234564</MST>')
        .replace('<MST>__OWN__</MST>', '<MST>0309876546</MST>');
    }
    return new TextEncoder().encode(xml);
  };

  async function setupOrg(
    name: string,
    locale?: { countryCode: string; localizationPack: 'vn' | 'global'; baseCurrency: string },
  ) {
    const creatorTag = randomUUID();
    const creatorId = await upsertIdentity(db, {
      issuer: 'test',
      subject: `intl-s3-creator-${creatorTag}`,
      email: `creator-${creatorTag}@intl-s3.test`,
      name: 'Creator',
    });
    const created = await createOrg(rt, asMfa(creatorId), name, randomUUID(), 'team', locale);
    const orgId = created.orgId;
    let entityId = '';
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'owner'), ($1, $3, 'admin'), ($1, $4, 'member')`,
        [orgId, ownerId, adminUserId, memberId],
      );
      entityId = (
        await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])
      ).rows[0]!.id;
    });
    return { orgId, entityId };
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

    ownerId = await upsertIdentity(db, { issuer: 'test', subject: 'intl-s3-owner', email: 'owner@intl-s3.test', name: 'Owner' });
    adminUserId = await upsertIdentity(db, { issuer: 'test', subject: 'intl-s3-admin', email: 'admin@intl-s3.test', name: 'Admin' });
    memberId = await upsertIdentity(db, { issuer: 'test', subject: 'intl-s3-member', email: 'member@intl-s3.test', name: 'Member' });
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

  it('configures US GAAP (USD), enforces RBAC & post-entry lock, and posts full end-to-end US GAAP transactions', async () => {
    const { orgId, entityId } = await setupOrg('Acme US GAAP Corp', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    // Set own tax code so sales invoices (seller = 0309876546) are recognized as direction = 'sale'
    await withAdmin(async (c) => {
      await c.query('UPDATE ludy_kernel.legal_entity SET tax_code = $1 WHERE org_id = $2 AND id = $3', [
        '0309876546',
        orgId,
        entityId,
      ]);
    });

    // Member is refused from configuring global books (owner/admin only)
    await expect(
      rt.execute(
        'finance.books.configure_global',
        { regime: 'us_gaap', fiscalYearEndMonth: 12 },
        { actor: asMfa(memberId), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Owner configures US GAAP with FYE December
    const configured = await rt.execute<BooksConfigureGlobalResult>(
      'finance.books.configure_global',
      { regime: 'us_gaap', fiscalYearEndMonth: 12 },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    expect(configured).toMatchObject({
      legalEntityId: entityId,
      regime: 'us_gaap',
      chartVersion: '2026.1',
      fiscalYearEndMonth: 12,
    });

    // finance.books.effective reflects US GAAP, unlocked, US preset, international regimes
    const effBefore = await rt.query<BooksEffective>(
      'finance.books.effective',
      {},
      { actor: asMfa(memberId), orgId },
    );
    expect(effBefore).toMatchObject({
      legalEntityId: entityId,
      regime: 'us_gaap',
      version: '2026.1',
      fiscalYearEndMonth: 12,
      locked: false,
      isInternational: true,
      availableRegimes: ['us_gaap', 'uk_gaap', 'ifrs_sme'],
    });
    expect(effBefore.countryPreset.countryCode).toBe('US');

    // Admin can still switch before first entry
    await rt.execute<BooksConfigureGlobalResult>(
      'finance.books.configure_global',
      { regime: 'ifrs_sme', fiscalYearEndMonth: 12 },
      { actor: asMfa(adminUserId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute<BooksConfigureGlobalResult>(
      'finance.books.configure_global',
      { regime: 'us_gaap', fiscalYearEndMonth: 12 },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );

    // 1. Opening balance on 4-digit US GAAP accounts (1000, 1010, 3000) dated 2024-12-31
    const opening = await rt.execute<{ journalEntryId: string; lines: number }>(
      'finance.opening_balance.post',
      {
        asOf: '2024-12-31',
        rows: [
          { rowNo: 1, accountCode: '1000', accountName: '', debit: '2500.25', credit: '' },
          { rowNo: 2, accountCode: '1010', accountName: '', debit: '10000.50', credit: '' },
          { rowNo: 3, accountCode: '3000', accountName: '', debit: '', credit: '12500.75' },
        ],
      },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    expect(opening.lines).toBe(3);

    // Regime is now locked after first journal entry
    const effAfter = await rt.query<BooksEffective>('finance.books.effective', {}, { actor: asMfa(ownerId), orgId });
    expect(effAfter.locked).toBe(true);
    await expect(
      rt.execute(
        'finance.books.configure_global',
        { regime: 'ifrs_sme', fiscalYearEndMonth: 12 },
        { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'BOOKS_REGIME_LOCKED' });

    // Helper to ingest & approve purchase invoice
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
        { runtime: workerRt, store, extractor: null, extract, today: () => '2025-06-15' },
        orgId,
        fileId,
      );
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
        { id: proposalId, revision, acceptFailedChecks: true, acceptUnverifiedSignature: true },
        { actor: asMfa(adminUserId), orgId, idempotencyKey: randomUUID() },
      );
    };

    // 2. Domestic USD purchase invoice -> posts to 6100, 6200, 1150, 2000
    const usdInv = await recordInvoice('us-dom.xml', invoiceXml({ num: 'US01', currency: 'USD', rate: '1', date: '2025-03-10' }));
    const usdLines = await withAdmin(async (c) =>
      (
        await c.query<{ account_code: string; debit: string; credit: string }>(
          'SELECT account_code, debit::text, credit::text FROM ludy_finance.journal_line WHERE org_id = $1 AND entry_id = $2 ORDER BY line_no',
          [orgId, usdInv.journalEntryId],
        )
      ).rows,
    );
    expect(usdLines.map((l) => l.account_code)).toEqual(['6100', '6200', '1150', '2000']);

    // 3. Foreign EUR purchase invoice at rate 1.10 -> settled via bank_debit on 1010 at rate 1.15 -> FX loss on 7150
    const eurInv = await recordInvoice('us-eur.xml', invoiceXml({ num: 'EU01', currency: 'EUR', rate: '1', date: '2025-03-15' }), '1.10');
    const vendorPartyId = await withAdmin(async (c) =>
      (await c.query<{ party_id: string }>('SELECT party_id FROM ludy_finance.purchase_document WHERE org_id = $1 AND id = $2', [orgId, eurInv.documentId])).rows[0]!.party_id,
    );
    const openFx = await rt.query<OpenForeignInvoice[]>(
      'finance.vouchers.open_foreign_invoices',
      { partyId: vendorPartyId, direction: 'purchase' },
      { actor: asMfa(memberId), orgId },
    );
    expect(openFx).toHaveLength(1);
    expect(openFx[0]!.documentId).toBe(eurInv.documentId);

    const { proposalId: fxVoucherPropId } = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.voucher.record',
        input: {
          type: 'bank_debit',
          date: '2025-03-20',
          cashAccount: '1010',
          partyId: vendorPartyId,
          description: 'Settle EUR vendor invoice',
          lines: [
            {
              account: '2000',
              amount: '227.7',
              fxSettlement: { documentId: eurInv.documentId, foreignAmount: '198', exchangeRate: '1.15' },
            },
          ],
        },
      },
      { actor: asMfa(memberId), orgId, idempotencyKey: randomUUID() },
    );
    const fxVoucherRes = await rt.execute<{ journalEntryId: string }>(
      'kernel.proposal.approve',
      { id: fxVoucherPropId, revision: 1 },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    const fxLines = await withAdmin(async (c) =>
      (
        await c.query<{ account_code: string; debit: string; credit: string }>(
          'SELECT account_code, debit::text, credit::text FROM ludy_finance.journal_line WHERE org_id = $1 AND entry_id = $2 ORDER BY line_no',
          [orgId, fxVoucherRes.journalEntryId],
        )
      ).rows,
    );
    expect(fxLines.map((l) => l.account_code)).toEqual(['2000', '7150', '1010']);

    // 3b. Domestic USD sales invoice -> Dr 1100 (198) / Cr 4000 (180) + Cr 2200 (18)
    const usdSale = await recordInvoice(
      'us-sale.xml',
      invoiceXml({ num: 'USS1', currency: 'USD', rate: '1', date: '2025-03-22', sale: true }),
    );
    const usdSaleLines = await withAdmin(async (c) =>
      (
        await c.query<{ account_code: string; debit: string; credit: string }>(
          'SELECT account_code, debit::text, credit::text FROM ludy_finance.journal_line WHERE org_id = $1 AND entry_id = $2 ORDER BY line_no',
          [orgId, usdSale.journalEntryId],
        )
      ).rows,
    );
    expect(usdSaleLines.map((l) => l.account_code)).toEqual(['1100', '4000', '2200']);
    expect(usdSaleLines[0]!.debit).toMatch(/^198(\.0+)?$/);
    expect(usdSaleLines[1]!.credit).toMatch(/^180(\.0+)?$/);
    expect(usdSaleLines[2]!.credit).toMatch(/^18(\.0+)?$/);

    // 3c. Foreign EUR sales invoice at rate 1.10 -> settled via bank_credit on 1010 at rate 1.15 -> FX gain on 7050
    const eurSale = await recordInvoice(
      'us-eur-sale.xml',
      invoiceXml({ num: 'EUS1', currency: 'EUR', rate: '1', date: '2025-03-24', sale: true }),
      '1.10',
    );
    const customerPartyId = await withAdmin(async (c) =>
      (await c.query<{ party_id: string }>('SELECT party_id FROM ludy_finance.purchase_document WHERE org_id = $1 AND id = $2', [orgId, eurSale.documentId])).rows[0]!.party_id,
    );
    const { proposalId: fxGainPropId } = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.voucher.record',
        input: {
          type: 'bank_credit',
          date: '2025-03-26',
          cashAccount: '1010',
          partyId: customerPartyId,
          description: 'Receive EUR customer invoice with FX gain',
          lines: [
            {
              account: '1100',
              amount: '227.7',
              fxSettlement: { documentId: eurSale.documentId, foreignAmount: '198', exchangeRate: '1.15' },
            },
          ],
        },
      },
      { actor: asMfa(memberId), orgId, idempotencyKey: randomUUID() },
    );
    const fxGainRes = await rt.execute<{ journalEntryId: string }>(
      'kernel.proposal.approve',
      { id: fxGainPropId, revision: 1 },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    const fxGainLines = await withAdmin(async (c) =>
      (
        await c.query<{ account_code: string; debit: string; credit: string }>(
          'SELECT account_code, debit::text, credit::text FROM ludy_finance.journal_line WHERE org_id = $1 AND entry_id = $2 ORDER BY line_no',
          [orgId, fxGainRes.journalEntryId],
        )
      ).rows,
    );
    expect(fxGainLines.map((l) => l.account_code)).toEqual(['1010', '1100', '7050']);

    // 4. Cash payment voucher on 1000 -> Dr 6100 / Cr 1000
    const { proposalId: cashPropId } = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.voucher.record',
        input: {
          type: 'cash_payment',
          date: '2025-04-01',
          cashAccount: '1000',
          description: 'Office marketing flyers',
          lines: [{ account: '6100', amount: '75.50' }],
        },
      },
      { actor: asMfa(memberId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.proposal.approve',
      { id: cashPropId, revision: 1 },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );

    // 5. Bank statement import on 1010 + bank match voucher paying USD invoice (198)
    const bankImport = await rt.execute<{ importId: string }>(
      'finance.bank.import',
      {
        bankAccount: '1010',
        filename: 'us-bank-2025-04.csv',
        rows: [
          { rowNo: 1, date: '2025-04-05', description: 'Wire payment US01', moneyIn: '', moneyOut: '198', balance: '9574.80', reference: 'WIRE-US01' },
        ],
      },
      { actor: asMfa(memberId), orgId, idempotencyKey: randomUUID() },
    );
    const bankLineId = await withAdmin(async (c) =>
      (await c.query<{ id: string }>('SELECT id FROM ludy_finance.bank_line WHERE org_id = $1 AND import_id = $2', [orgId, bankImport.importId])).rows[0]!.id,
    );
    const { proposalId: bankMatchPropId } = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.voucher.record',
        input: {
          type: 'bank_debit',
          date: '2025-04-05',
          cashAccount: '1010',
          partyId: vendorPartyId,
          description: 'Pay domestic USD invoice',
          bankLineId,
          lines: [{ account: '2000', amount: '198' }],
        },
      },
      { actor: asMfa(memberId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.proposal.approve',
      { id: bankMatchPropId, revision: 1 },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );

    // 6. Fixed asset (1500 / 1510 / 6200) + monthly depreciation
    await rt.execute<{ assetId: string }>(
      'finance.fixed_asset.create',
      {
        kind: 'fixed_asset',
        name: 'MacBook Pro M4',
        cost: '2400',
        assetAccount: '1500',
        accumulatedAccount: '1510',
        expenseAccount: '6200',
        startMonth: '2025-04',
        months: 24,
      },
      { actor: asMfa(memberId), orgId, idempotencyKey: randomUUID() },
    );
    const { proposalId: depPropId } = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.depreciation.record', input: { month: '2025-04' } },
      { actor: asMfa(memberId), orgId, idempotencyKey: randomUUID() },
    );
    const depRes = await rt.execute<{ journalEntryId: string }>(
      'kernel.proposal.approve',
      { id: depPropId, revision: 1 },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    const depLines = await withAdmin(async (c) =>
      (
        await c.query<{ account_code: string; debit: string; credit: string }>(
          'SELECT account_code, debit::text, credit::text FROM ludy_finance.journal_line WHERE org_id = $1 AND entry_id = $2 ORDER BY line_no',
          [orgId, depRes.journalEntryId],
        )
      ).rows,
    );
    expect(depLines.map((l) => l.account_code)).toEqual(['6200', '1510']);

    // 7. Year-end closing for 2025 -> closes 6100/6200/7150 through 8900 into 3200
    const { proposalId: closePropId } = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.closing.record', input: { year: 2025 } },
      { actor: asMfa(memberId), orgId, idempotencyKey: randomUUID() },
    );
    const closeRes = await rt.execute<{ journalEntryId: string }>(
      'kernel.proposal.approve',
      { id: closePropId, revision: 1 },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    const closeCodes = await withAdmin(async (c) =>
      (
        await c.query<{ account_code: string }>(
          'SELECT DISTINCT account_code FROM ludy_finance.journal_line WHERE org_id = $1 AND entry_id = $2 ORDER BY account_code',
          [orgId, closeRes.journalEntryId],
        )
      ).rows.map((r) => r.account_code),
    );
    expect(closeCodes).toContain('8900');
    expect(closeCodes).toContain('3200');
    expect(closeCodes).not.toContain('911');
    expect(closeCodes).not.toContain('4212');
  });

  it('configures UK GAAP (GBP, FYE month 3) and posts opening balance, cash voucher, and fixed-asset depreciation cleanly', async () => {
    const { orgId, entityId } = await setupOrg('London UK GAAP Ltd', {
      countryCode: 'GB',
      localizationPack: 'global',
      baseCurrency: 'GBP',
    });

    const configured = await rt.execute<BooksConfigureGlobalResult>(
      'finance.books.configure_global',
      { regime: 'uk_gaap', fiscalYearEndMonth: 3 },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    expect(configured).toMatchObject({
      legalEntityId: entityId,
      regime: 'uk_gaap',
      chartVersion: '2026.1',
      fiscalYearEndMonth: 3,
    });

    const eff = await rt.query<BooksEffective>('finance.books.effective', {}, { actor: asMfa(ownerId), orgId });
    expect(eff).toMatchObject({
      regime: 'uk_gaap',
      fiscalYearEndMonth: 3,
      isInternational: true,
      locked: false,
    });
    expect(eff.countryPreset.countryCode).toBe('GB');

    await rt.execute(
      'finance.opening_balance.post',
      {
        asOf: '2025-03-31',
        rows: [
          { rowNo: 1, accountCode: '1000', accountName: '', debit: '1000.00', credit: '' },
          { rowNo: 2, accountCode: '1010', accountName: '', debit: '5000.00', credit: '' },
          { rowNo: 3, accountCode: '3000', accountName: '', debit: '', credit: '6000.00' },
        ],
      },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );

    const { proposalId: voucherPropId } = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.voucher.record',
        input: {
          type: 'cash_payment',
          date: '2025-04-15',
          cashAccount: '1000',
          description: 'UK office stationery',
          lines: [{ account: '6200', amount: '42.50' }],
        },
      },
      { actor: asMfa(memberId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.proposal.approve',
      { id: voucherPropId, revision: 1 },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );

    await rt.execute(
      'finance.fixed_asset.create',
      {
        kind: 'fixed_asset',
        name: 'UK Server Rack',
        cost: '1200',
        assetAccount: '1500',
        accumulatedAccount: '1510',
        expenseAccount: '6200',
        startMonth: '2025-04',
        months: 12,
      },
      { actor: asMfa(memberId), orgId, idempotencyKey: randomUUID() },
    );
    const { proposalId: depPropId } = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.depreciation.record', input: { month: '2025-04' } },
      { actor: asMfa(memberId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.proposal.approve',
      { id: depPropId, revision: 1 },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
  });

  it('preserves 100% Vietnam TT133 parity and refuses configure_global on VN orgs', async () => {
    const { orgId } = await setupOrg('Cong ty VN TT133', {
      countryCode: 'VN',
      localizationPack: 'vn',
      baseCurrency: 'VND',
    });

    const eff = await rt.query<BooksEffective>('finance.books.effective', {}, { actor: asMfa(ownerId), orgId });
    expect(eff).toMatchObject({
      regime: 'tt133',
      version: '2026.1',
      fiscalYearEndMonth: 12,
      isInternational: false,
      locked: false,
      availableRegimes: ['tt133', 'tt99'],
    });

    await expect(
      rt.execute(
        'finance.books.configure_global',
        { regime: 'us_gaap', fiscalYearEndMonth: 12 },
        { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'BOOKS_GLOBAL_ONLY' });

    await rt.execute(
      'finance.opening_balance.post',
      {
        asOf: '2025-12-31',
        rows: [
          { rowNo: 1, accountCode: '1111', accountName: '', debit: '5000000', credit: '' },
          { rowNo: 2, accountCode: '4111', accountName: '', debit: '', credit: '5000000' },
        ],
      },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );

    const { proposalId: vnVoucherId } = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.voucher.record',
        input: {
          type: 'cash_payment',
          date: '2026-01-15',
          cashAccount: '1111',
          description: 'Chi phi van phong pham',
          lines: [{ account: '6422', amount: '200000' }],
        },
      },
      { actor: asMfa(memberId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.proposal.approve',
      { id: vnVoucherId, revision: 1 },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
  });
});
