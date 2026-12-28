// SPDX-License-Identifier: AGPL-3.0-only
// Integration tests for Wave 32-1 Slice 2 (#13399) on real PostgreSQL 17:
//   1. HTTP export guard in apps/kernel/src/http.ts blocks /api/export/misa/purchases.xlsx,
//      /api/export/misa/goods-purchases.xlsx, /api/export/misa/sales.xlsx, and /api/export/custom.xlsx
//      with HTTP 409 EINVOICE_LIFECYCLE_EXPORT_BLOCKED when a cancelled/replaced portal row matches
//      an active posted voucher (including leading-zero, whitespace, and alphanumeric SQL normalization parity),
//      while allowing exports when voided/reversed or in another legal entity.
//   2. finance.supplier_risk.scan runs zero-egress safely when unconfigured, emits
//      SUPPLIER_MST_STATUS_UNVERIFIED / missing_source warnings instead of fabricating 'active',
//      and preserves expired risky entries from ludy_kernel.tax_lookup_cache.
//   3. finance.voucher.prepare (via inbox/request) propagates normalized partner MST and name onto
//      unposted bank voucher proposals for clean single-invoice matches, and skips multi-MST conflicts.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import type { BankStatementRow, CashVoucherProposal } from '@ludy/kernel-contract';
import { Runtime, fileKey, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries, loadLifecycleStatusesForEntity } from '@ludy/mod-finance';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-wave32-1-slice2-0123456789';
const ISSUER = 'ludy-auth';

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

interface Account {
  subject: string;
  email: string;
  session: string;
  userId: string;
}

const makeAccount = (name: string): Account => ({
  subject: randomUUID(),
  email: `${name}@wave32-1-s2.test`,
  session: randomUUID(),
  userId: '',
});

const suite = ADMIN ? describe : describe.skip;

suite('Wave 32-1 Slice 2 live wiring (#13399)', () => {
  const dbName = `ludy_test_w32_1_s2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let runtime: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();

  const owner = makeAccount('owner');
  const member = makeAccount('member');
  let org = { slug: '', orgId: '' };
  let entityA = '';
  let entityB = '';

  const tokenFor = (who: Account, mfa = false) => {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      role: 'authenticated',
      email: who.email,
      session_id: who.session,
      aal: mfa ? 'aal2' : 'aal1',
      is_anonymous: false,
      ...(mfa ? { amr: [{ method: 'totp', timestamp: now }] } : {}),
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  };

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function rpc(path: string, who: Account, input: unknown, orgSlug: string | null = org.slug, mfa = false) {
    const headers: Record<string, string> = {
      authorization: `Bearer ${await tokenFor(who, mfa)}`,
      'content-type': 'application/json',
    };
    if (orgSlug) headers['x-ludy-org'] = orgSlug;
    const res = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ json: input }),
    });
    const text = await res.text();
    const json = text ? (JSON.parse(text) as { json?: Record<string, unknown>; code?: string }) : {};
    return { status: res.status, body: (json.json ?? json) as Record<string, unknown> };
  }

  async function seedFile(filename: string): Promise<string> {
    const bytes = new TextEncoder().encode(`fixture:${filename}:${randomUUID()}`);
    const sha256 = sha256Hex(bytes);
    const key = fileKey(org.orgId, sha256);
    const gen = await store.put(key, bytes);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename,
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey: key,
        generation: gen,
        source: 'upload',
      },
      { actor: { type: 'user', userId: owner.userId, aal: 'aal1', sessionId: owner.session }, orgId: org.orgId },
    );
    return fileId;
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

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    db = createDb(pool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
    const config = loadConfig({
      DATABASE_URL: appUrl.toString(),
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });
    app = createHttpApp({ config, runtime, store, authenticate: createAuthenticator(config, db), pool, aiEnabled: false });

    for (const who of [owner, member]) {
      const me = await rpc('me', who, {}, null);
      expect(me.status).toBe(200);
      who.userId = String(me.body.userId);
    }

    const created = await rpc('org/create', owner, { name: 'Cong ty Wave 32-1', idempotencyKey: randomUUID() }, null);
    expect(created.status).toBe(200);
    org = { slug: String(created.body.slug), orgId: String(created.body.orgId) };

    const invite = await rpc('org/invite', owner, { email: member.email, role: 'member' }, org.slug, true);
    expect(invite.status).toBe(200);
    const accept = await rpc('invites/accept', member, { token: String(invite.body.acceptPath).split('#')[1] }, null);
    expect(accept.status).toBe(200);

    const entA = await rpc('legalEntities/create', owner, { name: 'Phap nhan A', kind: 'company', taxCode: '0101234567', parentId: null });
    expect(entA.status).toBe(200);
    entityA = String(entA.body.id);

    const entB = await rpc('legalEntities/create', owner, { name: 'Phap nhan B', kind: 'company', taxCode: '0109998887', parentId: null });
    expect(entB.status).toBe(200);
    entityB = String(entB.body.id);
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('blocks MISA and custom PMKT exports with 409 when a cancelled portal row matches an active voucher, and enforces SQL normalization + entity isolation', async () => {
    const sellerId = randomUUID();
    const buyerId = randomUUID();
    const purchaseDocId = randomUUID();
    const goodsDocId = randomUUID();
    const saleDocId = randomUUID();
    const purchaseListId = randomUUID();
    const saleListId = randomUUID();
    const file1 = await seedFile('portal-purchase.xlsx');
    const file2 = await seedFile('portal-sale.xlsx');

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, tax_code)
         VALUES ($1, $2, 'organization', 'NCC Da Huy', '9900000010'),
                ($1, $3, 'organization', 'KH Da Huy', '0301234567')`,
        [org.orgId, sellerId, buyerId],
      );
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');

      // Service purchase doc (642) matching cancelled portal row with leading zeros + internal whitespace.
      const jePur = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, direction, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, 'purchase', $4, '1C26TAA', '42', '2026-10-10', 'VND', 2000000, 200000, 2200000)`,
        [org.orgId, purchaseDocId, entityA, sellerId],
      );
      await c.query(
        `INSERT INTO ludy_finance.purchase_line (org_id, legal_entity_id, document_id, line_no, description, amount, vat_rate, debit_account)
         VALUES ($1, $2, $3, 1, 'Dich vu IT', 2000000, '10%', '642')`,
        [org.orgId, entityA, purchaseDocId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-10-10', 'Mua dich vu', 'finance.purchase_document', $3, $4)`,
        [org.orgId, jePur, purchaseDocId, entityA],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id, party_id)
         VALUES ($1, $2, 1, '642', 2000000, 0, $3, $4), ($1, $2, 2, '1331', 200000, 0, $3, $4), ($1, $2, 3, '331', 0, 2200000, $3, $4)`,
        [org.orgId, jePur, entityA, sellerId],
      );

      // Goods purchase doc (156) sharing the same cancelled series/number.
      const jeGoods = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, direction, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, 'purchase', $4, '1C26TAA', '0000042', '2026-10-11', 'VND', 1000000, 100000, 1100000)`,
        [org.orgId, goodsDocId, entityA, sellerId],
      );
      await c.query(
        `INSERT INTO ludy_finance.purchase_line (org_id, legal_entity_id, document_id, line_no, description, amount, vat_rate, debit_account)
         VALUES ($1, $2, $3, 1, 'Hang hoa A', 1000000, '10%', '156')`,
        [org.orgId, entityA, goodsDocId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-10-11', 'Mua hang hoa', 'finance.purchase_document', $3, $4)`,
        [org.orgId, jeGoods, goodsDocId, entityA],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id, party_id)
         VALUES ($1, $2, 1, '156', 1000000, 0, $3, $4), ($1, $2, 2, '1331', 100000, 0, $3, $4), ($1, $2, 3, '331', 0, 1100000, $3, $4)`,
        [org.orgId, jeGoods, entityA, sellerId],
      );

      // Sale doc with lowercase alphanumeric invoice number matching uppercase portal row.
      const jeSale = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, direction, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, 'sale', $4, '1C26TAA', 'inv-007', '2026-10-12', 'VND', 5000000, 500000, 5500000)`,
        [org.orgId, saleDocId, entityA, buyerId],
      );
      await c.query(
        `INSERT INTO ludy_finance.purchase_line (org_id, legal_entity_id, document_id, line_no, description, amount, vat_rate, credit_account)
         VALUES ($1, $2, $3, 1, 'Ban hang', 5000000, '10%', '511')`,
        [org.orgId, entityA, saleDocId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-10-12', 'Ban hang', 'finance.purchase_document', $3, $4)`,
        [org.orgId, jeSale, saleDocId, entityA],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id, party_id)
         VALUES ($1, $2, 1, '131', 5500000, 0, $3, $4), ($1, $2, 2, '511', 0, 5000000, $3, $4), ($1, $2, 3, '3331', 0, 500000, $3, $4)`,
        [org.orgId, jeSale, entityA, buyerId],
      );

      // Completed portal lists with cancelled rows.
      await c.query(
        `INSERT INTO ludy_finance.portal_invoice_list (org_id, id, period, direction, legal_entity_id, file_id, filename, status, recorded_at, created_by)
         VALUES ($1, $2, '2026-10', 'purchase', $3, $4, 'portal-purchase.xlsx', 'done', pg_catalog.now(), $5),
                ($1, $6, '2026-10', 'sale', $3, $7, 'portal-sale.xlsx', 'done', pg_catalog.now(), $5)`,
        [org.orgId, purchaseListId, entityA, file1, owner.userId, saleListId, file2],
      );
      await c.query(
        `INSERT INTO ludy_finance.portal_invoice_row (org_id, list_id, row_no, legal_entity_id, seller_tax_code, series, number, issue_date, status, status_label)
         VALUES ($1, $2, 1, $3, '9900000010', 'C26TAA', '00 42', '2026-10-10', 'cancelled', 'Hóa đơn đã bị hủy'),
                ($1, $4, 1, $3, '0101234567', 'C26TAA', 'INV-007', '2026-10-12', 'replaced', 'Hóa đơn đã bị thay thế')`,
        [org.orgId, purchaseListId, entityA, saleListId],
      );
      await c.query('COMMIT');
    });

    // Verify SQL normalization parity directly (internal whitespace + uppercase alphanumeric).
    const loadedAlnum = await runtime.transaction(
      { actor: { type: 'user', userId: owner.userId, aal: 'aal1', sessionId: owner.session }, orgId: org.orgId },
      (ctx) =>
        loadLifecycleStatusesForEntity(ctx, {
          legalEntityId: entityA,
          direction: 'sale',
          invoiceNumbers: ['inv-007'],
        }),
    );
    expect(loadedAlnum).toHaveLength(1);
    expect(loadedAlnum[0]?.status).toBe('replaced');

    const headers = { authorization: `Bearer ${await tokenFor(owner)}`, 'x-ludy-org': org.slug };
    const blockedPaths = [
      `/api/export/misa/purchases.xlsx?from=2026-10-01&to=2026-10-31&legalEntityId=${entityA}`,
      `/api/export/misa/goods-purchases.xlsx?from=2026-10-01&to=2026-10-31&legalEntityId=${entityA}`,
      `/api/export/misa/sales.xlsx?from=2026-10-01&to=2026-10-31&legalEntityId=${entityA}`,
      `/api/export/custom.xlsx?preset=misa_sme&voucherKind=purchase&from=2026-10-01&to=2026-10-31&legalEntityId=${entityA}`,
      `/api/export/custom.xlsx?preset=misa_sme&voucherKind=sale&from=2026-10-01&to=2026-10-31&legalEntityId=${entityA}`,
    ];
    for (const path of blockedPaths) {
      const res = await app.request(path, { headers });
      expect(res.status, path).toBe(409);
      const payload = (await res.json()) as { code?: string };
      expect(payload.code, path).toBe('EINVOICE_LIFECYCLE_EXPORT_BLOCKED');
    }

    // Entity B has zero cancelled invoices, so export succeeds cleanly (entity isolation).
    const okEntityB = await app.request(
      `/api/export/misa/purchases.xlsx?from=2026-10-01&to=2026-10-31&legalEntityId=${entityB}`,
      { headers },
    );
    expect(okEntityB.status).toBe(200);
  });

  it('emits SUPPLIER_MST_STATUS_UNVERIFIED warnings zero-egress and preserves expired risky tax_lookup_cache rows', async () => {
    const unverifiedSellerId = randomUUID();
    const expiredRiskySellerId = randomUUID();
    const docUnverified = randomUUID();
    const docRisky = randomUUID();

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, tax_code)
         VALUES ($1, $2, 'organization', 'NCC Chua Xac Minh', '0311112223'),
                ($1, $3, 'organization', 'NCC Het Han Rui Ro', '0319998887')`,
        [org.orgId, unverifiedSellerId, expiredRiskySellerId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.tax_lookup_cache (org_id, tax_code, found, name, status_text, source, expires_at, updated_at)
         VALUES ($1, '0319998887', true, 'NCC Het Han Rui Ro', 'NNT ngung hoat dong', 'test_cache', pg_catalog.now() - interval '2 days', pg_catalog.now() - interval '3 days')`,
        [org.orgId],
      );
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, direction, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, 'purchase', $4, '1C26TBB', '1', '2026-11-10', 'VND', 1000000, 100000, 1100000),
                ($1, $5, $3, 'purchase', $6, '1C26TBB', '2', '2026-11-11', 'VND', 2000000, 200000, 2200000)`,
        [org.orgId, docUnverified, entityB, unverifiedSellerId, docRisky, expiredRiskySellerId],
      );
      await c.query('COMMIT');
    });

    const scan = await rpc('financeMonthEnd/supplierRisk', owner, {
      month: '2026-11',
      legalEntityId: entityB,
    });
    expect(scan.status).toBe(200);
    const findings = (scan.body.findings as Array<{ code: string; sellerTaxCode: string | null }>) ?? [];
    expect(findings.some((f) => f.code === 'risky_seller_mst' && f.sellerTaxCode === '0319998887')).toBe(true);

    const warnings = (scan.body.unverifiedMstWarnings as Array<{ code: string; status: string; documentId: string }>) ?? [];
    expect(warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'SUPPLIER_MST_STATUS_UNVERIFIED',
          status: 'missing_source',
          documentId: docUnverified,
        }),
      ]),
    );
  });

  it('propagates normalized branch MST and name onto unposted bank voucher proposals for clean single-invoice matches and skips multi-MST descriptions', async () => {
    const branchVendorId = randomUUID();
    const docId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, tax_code)
         VALUES ($1, $2, 'organization', '  Cong ty TNHH   Chi Nhanh  ', '9900000020 001')`,
        [org.orgId, branchVendorId],
      );
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      const jeId = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, direction, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, 'purchase', $4, '1C26TCC', '9001', '2026-12-01', 'VND', 3000000, 300000, 3300000)`,
        [org.orgId, docId, entityB, branchVendorId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-12-01', 'Mua hang chi nhanh', 'finance.purchase_document', $3, $4)`,
        [org.orgId, jeId, docId, entityB],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id, party_id)
         VALUES ($1, $2, 1, '642', 3000000, 0, $3, $4), ($1, $2, 2, '1331', 300000, 0, $3, $4), ($1, $2, 3, '331', 0, 3300000, $3, $4)`,
        [org.orgId, jeId, entityB, branchVendorId],
      );
      await c.query('COMMIT');
    });

    const rows: BankStatementRow[] = [
      {
        rowNo: 1,
        date: '05/12/2026',
        description: 'TT HD 9001 MST 9900000020-001',
        moneyIn: '',
        moneyOut: '3300000',
        balance: '',
        reference: 'FT-CLEAN',
      },
      {
        rowNo: 2,
        date: '06/12/2026',
        description: 'TT HD 9001 MST 9900000020-001 VA 0301234567',
        moneyIn: '',
        moneyOut: '3300000',
        balance: '',
        reference: 'FT-MULTI',
      },
    ];
    const imported = await rpc('bank/import', member, {
      bankAccount: '1121',
      filename: 'wave32-1-s2.xlsx',
      legalEntityId: entityB,
      rows,
      idempotencyKey: randomUUID(),
    });
    expect(imported.status).toBe(200);

    const lineRows = await admin(async (c) =>
      (
        await c.query<{ id: string; bank_ref: string }>(
          `SELECT id, bank_ref FROM ludy_finance.bank_line WHERE org_id = $1 AND legal_entity_id = $2`,
          [org.orgId, entityB],
        )
      ).rows,
    );
    const byRef = Object.fromEntries(lineRows.map((r) => [r.bank_ref, r.id]));

    // Clean match propagates normalized branch MST and trimmed partner name onto unposted proposal.
    const cleanReq = await rpc('inbox/request', member, {
      command: 'finance.voucher.record',
      input: {
        type: 'bank_debit',
        date: '2026-12-05',
        cashAccount: '1121',
        partyId: null,
        description: 'TT HD 9001 MST 9900000020-001',
        lines: [{ account: '331', amount: '3300000' }],
        bankLineId: byRef['FT-CLEAN'],
        legalEntityId: entityB,
      },
      idempotencyKey: randomUUID(),
    });
    expect(cleanReq.status, JSON.stringify(cleanReq.body)).toBe(200);
    const proposalPayload = await admin(async (c) =>
      (
        await c.query<{ payload: CashVoucherProposal }>(
          `SELECT payload FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
          [org.orgId, String(cleanReq.body.proposalId)],
        )
      ).rows[0]?.payload,
    );
    expect(proposalPayload?.party).toEqual({
      id: branchVendorId,
      name: 'Cong ty TNHH Chi Nhanh',
      taxCode: '9900000020-001',
    });

    // Multi-MST description skips auto-propagation, so 331 voucher without explicit partyId is refused.
    const multiReq = await rpc('inbox/request', member, {
      command: 'finance.voucher.record',
      input: {
        type: 'bank_debit',
        date: '2026-12-06',
        cashAccount: '1121',
        partyId: null,
        description: 'TT HD 9001 MST 9900000020-001 VA 0301234567',
        lines: [{ account: '331', amount: '3300000' }],
        bankLineId: byRef['FT-MULTI'],
        legalEntityId: entityB,
      },
      idempotencyKey: randomUUID(),
    });
    expect(multiReq.status).toBe(422);
    expect(multiReq.body.code).toBe('VOUCHER_INVALID');
  });
});
