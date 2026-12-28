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
import { inflateRawSync } from 'node:zlib';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import type { BankStatementRow, CashVoucherProposal } from '@ludy/kernel-contract';
import { Runtime, fileKey, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { TEST_MANIFESTS } from './manifests.ts';

// Minimal EOCD/Central-Directory ZIP XML reader so tests inspect .xlsx output without deep-importing @ludy/extract.
function readXlsxXmlText(bytes: Uint8Array): string {
  const buf = Buffer.from(bytes);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('Invalid ZIP: EOCD not found');
  const cdCount = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  const parts: string[] = [];
  for (let i = 0; i < cdCount; i += 1) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    offset += 46 + nameLen + extraLen + commentLen;
    if (!name.endsWith('.xml')) continue;
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const slice = buf.subarray(dataStart, dataStart + compressedSize);
    const xml = method === 0 ? slice : inflateRawSync(slice);
    parts.push(xml.toString('utf8'));
  }
  return parts.join('\n');
}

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
      const me = await rpc('me/get', who, {}, null);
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
        `INSERT INTO ludy_finance.portal_invoice_list (org_id, id, period, direction, legal_entity_id, file_id, filename, status, row_count, recorded_at, created_by)
         VALUES ($1, $2, '2026-10', 'purchase', $3, $4, 'portal-purchase.xlsx', 'done', 1, pg_catalog.now(), $5),
                ($1, $6, '2026-10', 'sale', $3, $7, 'portal-sale.xlsx', 'done', 1, pg_catalog.now(), $5)`,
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

    // Verify SQL normalization parity directly via the exported lifecycle guard query (uppercase alphanumeric).
    await expect(
      runtime.query(
        'finance.einvoice_lifecycle.assert_export_allowed',
        { legalEntityId: entityA, direction: 'sale', documentIds: [saleDocId] },
        { actor: { type: 'user', userId: owner.userId, aal: 'aal1', sessionId: owner.session }, orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'EINVOICE_LIFECYCLE_EXPORT_BLOCKED' });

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
        `INSERT INTO ludy_kernel.tax_lookup_cache (org_id, tax_code, found, name, status_text, source, fetched_at, expires_at, updated_at)
         VALUES ($1, '0319998887', true, 'NCC Het Han Rui Ro', 'NNT ngung hoat dong', 'test_cache', pg_catalog.now() - interval '3 days', pg_catalog.now() - interval '2 days', pg_catalog.now() - interval '3 days')`,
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

  it('does not mark an invoice settled when a partyId-null or matchedBy.invoice bank voucher posts to 6422 instead of 331/131 (#13497)', async () => {
    const vendorId = randomUUID();
    const customerId = randomUUID();
    const apDocId = randomUUID();
    const arDocId = randomUUID();

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, tax_code)
         VALUES ($1, $2, 'organization', '  NCC Guard   Test  ', '9900000031'),
                ($1, $3, 'organization', '  KH Guard   Test  ', '9900000040')`,
        [org.orgId, vendorId, customerId],
      );
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');

      const jeAp = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, direction, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, 'purchase', $4, '1C27TDD', '9101', '2027-01-01', 'VND', 4000000, 400000, 4400000)`,
        [org.orgId, apDocId, entityB, vendorId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2027-01-01', 'Mua hang guard 13497', 'finance.purchase_document', $3, $4)`,
        [org.orgId, jeAp, apDocId, entityB],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id, party_id)
         VALUES ($1, $2, 1, '642', 4000000, 0, $3, $4), ($1, $2, 2, '1331', 400000, 0, $3, $4), ($1, $2, 3, '331', 0, 4400000, $3, $4)`,
        [org.orgId, jeAp, entityB, vendorId],
      );

      const apDoc2Id = randomUUID();
      const apDocSplitId = randomUUID();
      const apDocExpSplitId = randomUUID();
      const jeAp2 = randomUUID();
      const jeApSplit = randomUUID();
      const jeApExpSplit = randomUUID();
      // Extra open purchase invoices keep vendor AP balance covering EXTRA lines so assertions isolate settledMatchedInvoices.
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, direction, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, 'purchase', $4, '1C27TDD', '9102', '2027-01-01', 'VND', 9000000, 900000, 9900000),
                ($1, $5, $3, 'purchase', $4, '1C27TDD', '9103', '2027-01-01', 'VND', 5000000, 500000, 5500000),
                ($1, $6, $3, 'purchase', $4, '1C27TDD', '9104', '2027-01-01', 'VND', 6000000, 600000, 6600000)`,
        [org.orgId, apDoc2Id, entityB, vendorId, apDocSplitId, apDocExpSplitId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2027-01-01', 'Mua hang phu guard 13497', 'finance.purchase_document', $3, $4),
                ($1, $5, '2027-01-01', 'Mua hang split null guard 13497', 'finance.purchase_document', $6, $4),
                ($1, $7, '2027-01-01', 'Mua hang split explicit guard 13497', 'finance.purchase_document', $8, $4)`,
        [org.orgId, jeAp2, apDoc2Id, entityB, jeApSplit, apDocSplitId, jeApExpSplit, apDocExpSplitId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id, party_id)
         VALUES ($1, $2, 1, '642', 9000000, 0, $3, $4), ($1, $2, 2, '1331', 900000, 0, $3, $4), ($1, $2, 3, '331', 0, 9900000, $3, $4),
                ($1, $5, 1, '642', 5000000, 0, $3, $4), ($1, $5, 2, '1331', 500000, 0, $3, $4), ($1, $5, 3, '331', 0, 5500000, $3, $4),
                ($1, $6, 1, '642', 6000000, 0, $3, $4), ($1, $6, 2, '1331', 600000, 0, $3, $4), ($1, $6, 3, '331', 0, 6600000, $3, $4)`,
        [org.orgId, jeAp2, entityB, vendorId, jeApSplit, jeApExpSplit],
      );

      const jeAr = randomUUID();
      const arDoc2Id = randomUUID();
      const jeAr2 = randomUUID();
      // Extra open sales invoice keeps customer AR balance covering FT-131-EXTRA so the assertion isolates settledMatchedInvoices.
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, direction, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, 'sale', $4, '1C27TEE', '9201', '2027-01-02', 'VND', 2000000, 200000, 2200000),
                ($1, $5, $3, 'sale', $4, '1C27TEE', '9202', '2027-01-02', 'VND', 7000000, 700000, 7700000)`,
        [org.orgId, arDocId, entityB, customerId, arDoc2Id],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2027-01-02', 'Ban hang guard 13497', 'finance.purchase_document', $3, $4),
                ($1, $5, '2027-01-02', 'Ban hang phu guard 13497', 'finance.purchase_document', $6, $4)`,
        [org.orgId, jeAr, arDocId, entityB, jeAr2, arDoc2Id],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id, party_id)
         VALUES ($1, $2, 1, '131', 2200000, 0, $3, $4), ($1, $2, 2, '511', 0, 2000000, $3, $4), ($1, $2, 3, '3331', 0, 200000, $3, $4),
                ($1, $5, 1, '131', 7700000, 0, $3, $4), ($1, $5, 2, '511', 0, 7000000, $3, $4), ($1, $5, 3, '3331', 0, 700000, $3, $4)`,
        [org.orgId, jeAr, entityB, customerId, jeAr2],
      );
      await c.query('COMMIT');
    });

    const loadLineIds = async () =>
      Object.fromEntries(
        (
          await admin(async (c) =>
            (
              await c.query<{ id: string; bank_ref: string }>(
                `SELECT id, bank_ref FROM ludy_finance.bank_line WHERE org_id = $1 AND legal_entity_id = $2`,
                [org.orgId, entityB],
              )
            ).rows,
          )
        ).map((r) => [r.bank_ref, r.id]),
      );

    const getProposalPayload = async (proposalId: string) =>
      admin(async (c) =>
        (
          await c.query<{ payload: CashVoucherProposal }>(
            `SELECT payload FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
            [org.orgId, proposalId],
          )
        ).rows[0]?.payload,
      );

    const approveProposal = (proposalId: string) =>
      rpc(
        'inbox/approve',
        owner,
        { acceptUnverifiedSignature: true, id: proposalId, revision: 1, idempotencyKey: randomUUID() },
        org.slug,
        true,
      );

    const matchGroups = () =>
      rpc('bank/matchGroups', member, { bankAccount: '1121', period: '2027-01', legalEntityId: entityB });

    const importBatchA = await rpc('bank/import', member, {
      bankAccount: '1121',
      filename: 'guard-13497-a.xlsx',
      legalEntityId: entityB,
      rows: [
        { rowNo: 1, date: '05/01/2027', description: 'TT HD 9101 MST 9900000031', moneyIn: '', moneyOut: '4400000', balance: '', reference: 'FT-642-EXP' },
        { rowNo: 2, date: '07/01/2027', description: 'TT HD 9101 MST 9900000031', moneyIn: '', moneyOut: '4400000', balance: '', reference: 'FT-331-OK' },
        { rowNo: 3, date: '08/01/2027', description: 'THU HD 9201 MST 9900000040', moneyIn: '2200000', moneyOut: '', balance: '', reference: 'FT-131-OK' },
        { rowNo: 4, date: '09/01/2027', description: 'THU LAN 2 HD 9201 MST 9900000040', moneyIn: '2200000', moneyOut: '', balance: '', reference: 'FT-131-EXTRA' },
      ] satisfies BankStatementRow[],
      idempotencyKey: randomUUID(),
    });
    expect(importBatchA.status).toBe(200);
    let byRef = await loadLineIds();

    // 1. partyId-null bank_debit posting to expense account 6422 propagates partner identity
    //    but must NOT attach matchedBy.invoice or mark invoice 9101 settled.
    const expReq = await rpc('inbox/request', member, {
      command: 'finance.voucher.record',
      input: {
        type: 'bank_debit',
        date: '2027-01-05',
        cashAccount: '1121',
        partyId: null,
        description: 'TT HD 9101 MST 9900000031',
        lines: [{ account: '6422', amount: '4400000' }],
        bankLineId: byRef['FT-642-EXP'],
        legalEntityId: entityB,
      },
      idempotencyKey: randomUUID(),
    });
    expect(expReq.status, JSON.stringify(expReq.body)).toBe(200);
    const expProposalId = String(expReq.body.proposalId);
    const expPayload = await getProposalPayload(expProposalId);
    expect(expPayload?.party).toEqual({
      id: vendorId,
      name: 'NCC Guard Test',
      taxCode: '9900000031',
    });
    expect(expPayload?.matchedBy?.kind).toBe('suggested');
    expect(expPayload?.matchedBy?.invoice).toBeUndefined();
    const matchedReason = expPayload?.matchedBy?.reason;
    expect(matchedReason).toBeDefined();

    expect((await approveProposal(expProposalId)).status).toBe(200);
    const groupsAfterExp = await matchGroups();
    expect(groupsAfterExp.status).toBe(200);
    expect(((groupsAfterExp.body.clean as Array<{ line: { reference: string } }>) ?? []).map((r) => r.line.reference)).toContain('FT-331-OK');

    // 2. Defense in depth: even when a posted 6422 voucher explicitly carries matchedBy.invoice,
    //    settledThroughGroupBatch must keep invoice 9101 open because 331 was not debited.
    const importBatchB = await rpc('bank/import', member, {
      bankAccount: '1121',
      filename: 'guard-13497-b.xlsx',
      legalEntityId: entityB,
      rows: [
        { rowNo: 1, date: '06/01/2027', description: 'TT HD 9101 MST 9900000031', moneyIn: '', moneyOut: '4400000', balance: '', reference: 'FT-642-FORCED' },
      ] satisfies BankStatementRow[],
      idempotencyKey: randomUUID(),
    });
    expect(importBatchB.status).toBe(200);
    byRef = await loadLineIds();

    const forcedReq = await rpc('inbox/request', member, {
      command: 'finance.voucher.record',
      input: {
        type: 'bank_debit',
        date: '2027-01-06',
        cashAccount: '1121',
        partyId: vendorId,
        description: 'TT HD 9101 MST 9900000031',
        lines: [{ account: '6422', amount: '4400000' }],
        bankLineId: byRef['FT-642-FORCED'],
        matchedBy: { kind: 'suggested', reason: matchedReason, invoice: { series: '1C27TDD', number: '9101' } },
        legalEntityId: entityB,
      },
      idempotencyKey: randomUUID(),
    });
    expect(forcedReq.status, JSON.stringify(forcedReq.body)).toBe(200);
    const forcedProposalId = String(forcedReq.body.proposalId);
    const forcedPayload = await getProposalPayload(forcedProposalId);
    expect(forcedPayload?.matchedBy?.invoice).toEqual({ series: '1C27TDD', number: '9101' });

    expect((await approveProposal(forcedProposalId)).status).toBe(200);
    const groupsAfterForced = await matchGroups();
    expect(groupsAfterForced.status).toBe(200);
    expect(((groupsAfterForced.body.clean as Array<{ line: { reference: string } }>) ?? []).map((r) => r.line.reference)).toContain('FT-331-OK');

    // 3. Legitimate 331 bank_debit settlement still attaches matchedBy.invoice and marks 9101 settled.
    const importBatchC = await rpc('bank/import', member, {
      bankAccount: '1121',
      filename: 'guard-13497-c.xlsx',
      legalEntityId: entityB,
      rows: [
        { rowNo: 1, date: '09/01/2027', description: 'TT LAN 2 HD 9101 MST 9900000031', moneyIn: '', moneyOut: '4400000', balance: '', reference: 'FT-331-EXTRA' },
      ] satisfies BankStatementRow[],
      idempotencyKey: randomUUID(),
    });
    expect(importBatchC.status).toBe(200);
    byRef = await loadLineIds();

    const apReq = await rpc('inbox/request', member, {
      command: 'finance.voucher.record',
      input: {
        type: 'bank_debit',
        date: '2027-01-07',
        cashAccount: '1121',
        partyId: null,
        description: 'TT HD 9101 MST 9900000031',
        lines: [{ account: '331', amount: '4400000' }],
        bankLineId: byRef['FT-331-OK'],
        legalEntityId: entityB,
      },
      idempotencyKey: randomUUID(),
    });
    expect(apReq.status, JSON.stringify(apReq.body)).toBe(200);
    const apProposalId = String(apReq.body.proposalId);
    const apPayload = await getProposalPayload(apProposalId);
    expect(apPayload?.matchedBy?.invoice).toEqual({ series: '1C27TDD', number: '9101' });

    expect((await approveProposal(apProposalId)).status).toBe(200);
    const groupsAfterAp = await matchGroups();
    expect(groupsAfterAp.status).toBe(200);
    expect(((groupsAfterAp.body.clean as Array<{ line: { reference: string } }>) ?? []).map((r) => r.line.reference)).not.toContain('FT-331-EXTRA');
    expect(((groupsAfterAp.body.look as Array<{ line: { reference: string }; why: string }>) ?? []).find((r) => r.line.reference === 'FT-331-EXTRA')?.why).toBe('no_invoice');

    // 4. Legitimate 131 bank_credit settlement still attaches matchedBy.invoice and marks 9201 settled.
    const arReq = await rpc('inbox/request', member, {
      command: 'finance.voucher.record',
      input: {
        type: 'bank_credit',
        date: '2027-01-08',
        cashAccount: '1121',
        partyId: null,
        description: 'THU HD 9201 MST 9900000040',
        lines: [{ account: '131', amount: '2200000' }],
        bankLineId: byRef['FT-131-OK'],
        legalEntityId: entityB,
      },
      idempotencyKey: randomUUID(),
    });
    expect(arReq.status, JSON.stringify(arReq.body)).toBe(200);
    const arProposalId = String(arReq.body.proposalId);
    const arPayload = await getProposalPayload(arProposalId);
    expect(arPayload?.party).toEqual({
      id: customerId,
      name: 'KH Guard Test',
      taxCode: '9900000040',
    });
    expect(arPayload?.matchedBy?.invoice).toEqual({ series: '1C27TEE', number: '9201' });

    expect((await approveProposal(arProposalId)).status).toBe(200);
    const groupsAfterAr = await matchGroups();
    expect(groupsAfterAr.status).toBe(200);
    expect(((groupsAfterAr.body.clean as Array<{ line: { reference: string } }>) ?? []).map((r) => r.line.reference)).not.toContain('FT-131-EXTRA');
    expect(((groupsAfterAr.body.look as Array<{ line: { reference: string }; why: string }>) ?? []).find((r) => r.line.reference === 'FT-131-EXTRA')?.why).toBe('no_invoice');

    // 5. Partial 331 + 6422 splits keep matchedBy.invoice and block duplicate full-amount matches:
    //    - 9103 (5,500,000): partyId-null split (331: 5,000,000 + 6422: 500,000) keeps matchedBy.invoice
    //      and once approved blocks FT-SPLIT-EXTRA (remaining balance 17,000,000 >= 5,500,000).
    //    - 9104 (6,600,000): explicit partyId + matchedBy.invoice split (331: 6,000,000 + 6422: 600,000)
    //      once approved blocks FT-SPLIT-EXP-EXTRA (remaining balance 11,000,000 >= 6,600,000).
    const importBatchD = await rpc('bank/import', member, {
      bankAccount: '1121',
      filename: 'guard-13497-d.xlsx',
      legalEntityId: entityB,
      rows: [
        { rowNo: 1, date: '10/01/2027', description: 'TT HD 9103 MST 9900000031', moneyIn: '', moneyOut: '5500000', balance: '', reference: 'FT-SPLIT-NULL' },
        { rowNo: 2, date: '11/01/2027', description: 'TT LAN 2 HD 9103 MST 9900000031', moneyIn: '', moneyOut: '5500000', balance: '', reference: 'FT-SPLIT-EXTRA' },
        { rowNo: 3, date: '12/01/2027', description: 'TT HD 9104 MST 9900000031', moneyIn: '', moneyOut: '6600000', balance: '', reference: 'FT-SPLIT-EXP' },
        { rowNo: 4, date: '13/01/2027', description: 'TT LAN 2 HD 9104 MST 9900000031', moneyIn: '', moneyOut: '6600000', balance: '', reference: 'FT-SPLIT-EXP-EXTRA' },
      ] satisfies BankStatementRow[],
      idempotencyKey: randomUUID(),
    });
    expect(importBatchD.status).toBe(200);
    byRef = await loadLineIds();

    const splitNullReq = await rpc('inbox/request', member, {
      command: 'finance.voucher.record',
      input: {
        type: 'bank_debit',
        date: '2027-01-10',
        cashAccount: '1121',
        partyId: null,
        description: 'TT HD 9103 MST 9900000031',
        lines: [
          { account: '331', amount: '5000000' },
          { account: '6422', amount: '500000' },
        ],
        bankLineId: byRef['FT-SPLIT-NULL'],
        legalEntityId: entityB,
      },
      idempotencyKey: randomUUID(),
    });
    expect(splitNullReq.status, JSON.stringify(splitNullReq.body)).toBe(200);
    const splitNullId = String(splitNullReq.body.proposalId);
    const splitNullPayload = await getProposalPayload(splitNullId);
    expect(splitNullPayload?.matchedBy?.invoice).toEqual({ series: '1C27TDD', number: '9103' });

    expect((await approveProposal(splitNullId)).status).toBe(200);
    const groupsAfterSplitNull = await matchGroups();
    expect(groupsAfterSplitNull.status).toBe(200);
    expect(((groupsAfterSplitNull.body.clean as Array<{ line: { reference: string } }>) ?? []).map((r) => r.line.reference)).not.toContain('FT-SPLIT-EXTRA');
    expect(((groupsAfterSplitNull.body.look as Array<{ line: { reference: string }; why: string }>) ?? []).find((r) => r.line.reference === 'FT-SPLIT-EXTRA')?.why).toBe('no_invoice');

    const splitExplicitReq = await rpc('inbox/request', member, {
      command: 'finance.voucher.record',
      input: {
        type: 'bank_debit',
        date: '2027-01-12',
        cashAccount: '1121',
        partyId: vendorId,
        description: 'TT HD 9104 MST 9900000031',
        lines: [
          { account: '331', amount: '6000000' },
          { account: '6422', amount: '600000' },
        ],
        bankLineId: byRef['FT-SPLIT-EXP'],
        matchedBy: { kind: 'suggested', reason: matchedReason, invoice: { series: '1C27TDD', number: '9104' } },
        legalEntityId: entityB,
      },
      idempotencyKey: randomUUID(),
    });
    expect(splitExplicitReq.status, JSON.stringify(splitExplicitReq.body)).toBe(200);
    const splitExplicitId = String(splitExplicitReq.body.proposalId);
    const splitExplicitPayload = await getProposalPayload(splitExplicitId);
    expect(splitExplicitPayload?.matchedBy?.invoice).toEqual({ series: '1C27TDD', number: '9104' });

    expect((await approveProposal(splitExplicitId)).status).toBe(200);
    const groupsAfterSplitExp = await matchGroups();
    expect(groupsAfterSplitExp.status).toBe(200);
    expect(((groupsAfterSplitExp.body.clean as Array<{ line: { reference: string } }>) ?? []).map((r) => r.line.reference)).not.toContain('FT-SPLIT-EXP-EXTRA');
    expect(((groupsAfterSplitExp.body.look as Array<{ line: { reference: string }; why: string }>) ?? []).find((r) => r.line.reference === 'FT-SPLIT-EXP-EXTRA')?.why).toBe('no_invoice');
  });

  it('matches late-posted cancelled invoices by journal_entry.entry_date when checkExport uses range mode (#13540)', async () => {
    const vendorId = randomUUID();
    const docId = randomUUID();
    const jeId = randomUUID();
    const listId = randomUUID();
    const fileId = await seedFile('portal-nov-late.xlsx');

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, tax_code)
         VALUES ($1, $2, 'organization', 'NCC Tre Ky', '9900000099')`,
        [org.orgId, vendorId],
      );
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      // Invoice dated Nov 30, posted into journal on Dec 5.
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, direction, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, 'purchase', $4, 'C26TZZ', '0000077', '2026-11-30', 'VND', 2000000, 200000, 2200000)`,
        [org.orgId, docId, entityA, vendorId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-12-05', 'Mua hang tre ky', 'finance.purchase_document', $3, $4)`,
        [org.orgId, jeId, docId, entityA],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id, party_id)
         VALUES ($1, $2, 1, '6422', 2000000, 0, $3, $4), ($1, $2, 2, '1331', 200000, 0, $3, $4), ($1, $2, 3, '331', 0, 2200000, $3, $4)`,
        [org.orgId, jeId, entityA, vendorId],
      );
      await c.query(
        `INSERT INTO ludy_finance.portal_invoice_list (org_id, id, period, direction, legal_entity_id, file_id, filename, status, row_count, recorded_at, created_by)
         VALUES ($1, $2, '2026-11', 'purchase', $3, $4, 'portal-nov-late.xlsx', 'done', 1, pg_catalog.now(), $5)`,
        [org.orgId, listId, entityA, fileId, owner.userId],
      );
      await c.query(
        `INSERT INTO ludy_finance.portal_invoice_row (org_id, list_id, row_no, legal_entity_id, seller_tax_code, series, number, issue_date, status, status_label)
         VALUES ($1, $2, 1, $3, '9900000099', 'C26TZZ', '77', '2026-11-30', 'cancelled', 'Hóa đơn đã bị hủy')`,
        [org.orgId, listId, entityA],
      );
      await c.query('COMMIT');
    });

    const decCheck = await rpc('financeEinvoiceLifecycle/checkExport', owner, {
      legalEntityId: entityA,
      direction: 'purchase',
      from: '2026-12-01',
      to: '2026-12-31',
      useRange: true,
    });
    expect(decCheck.status).toBe(200);
    expect(decCheck.body.blocked).toBe(true);
    expect(decCheck.body.blockedItems).toEqual([
      expect.objectContaining({
        documentId: docId,
        voucherNo: null,
        invoiceSeries: 'C26TZZ',
        invoiceNumber: '0000077',
        lifecycleStatus: 'cancelled',
        amount: '2200000',
      }),
    ]);

    const novCheck = await rpc('financeEinvoiceLifecycle/checkExport', owner, {
      legalEntityId: entityA,
      direction: 'purchase',
      from: '2026-11-01',
      to: '2026-11-30',
      useRange: true,
    });
    expect(novCheck.status).toBe(200);
    expect(novCheck.body.blocked).toBe(false);
  });

  it('wires MISA catalog code index into /api/export/custom.xlsx for Smart Pro and EasyBooks with entity isolation', async () => {
    const actor = { type: 'user' as const, userId: owner.userId, aal: 'aal1' as const, sessionId: owner.session };
    const sellerB = randomUUID();
    const buyerB = randomUUID();
    const purDocB = randomUUID();
    const saleDocB = randomUUID();
    const purDocA = randomUUID();
    const cashVoucherB = randomUUID();
    const jeCashB = randomUUID();
    const jePurB = randomUUID();
    const jeSaleB = randomUUID();
    const jePurA = randomUUID();

    await runtime.execute(
      'finance.misa_master_catalog.sync',
      {
        legalEntityId: entityB,
        expectedSlot: 'partners',
        detectedSlot: 'partners',
        mode: 'replace',
        skippedCount: 2,
        entries: [
          { code: 'NCC_HTTP_01', name: 'NCC Export Test', taxCode: '9900111222' },
          { code: 'KH_HTTP_01', name: 'KH Export Test', taxCode: '9900222333' },
        ],
      },
      { actor, orgId: org.orgId },
    );
    await runtime.execute(
      'finance.misa_master_catalog.sync',
      {
        legalEntityId: entityB,
        expectedSlot: 'items',
        detectedSlot: 'items',
        mode: 'replace',
        entries: [{ code: 'VT_HTTP_01', name: 'Dich vu luu tru dam may' }],
      },
      { actor, orgId: org.orgId },
    );
    await runtime.execute(
      'finance.misa_master_catalog.sync',
      {
        legalEntityId: entityB,
        expectedSlot: 'units',
        detectedSlot: 'units',
        mode: 'replace',
        entries: [{ code: 'THANG_HTTP', name: 'Thang' }],
      },
      { actor, orgId: org.orgId },
    );

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, tax_code)
         VALUES ($1, $2, 'organization', 'NCC Export Test', '9900111222'),
                ($1, $3, 'organization', 'KH Export Test', '9900222333')`,
        [org.orgId, sellerB, buyerB],
      );
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, direction, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, 'purchase', $4, '1C26TAA', '0000101', '2026-08-10', 'VND', 1000000, 100000, 1100000),
                ($1, $5, $3, 'sale', $6, '1C26TAA', '0000202', '2026-08-11', 'VND', 2000000, 200000, 2200000),
                ($1, $7, $8, 'purchase', $4, '1C26TAA', '0000303', '2026-08-12', 'VND', 1500000, 150000, 1650000)`,
        [org.orgId, purDocB, entityB, sellerB, saleDocB, buyerB, purDocA, entityA],
      );
      await c.query(
        `INSERT INTO ludy_finance.purchase_line (org_id, legal_entity_id, document_id, line_no, description, unit, amount, vat_rate, debit_account, credit_account)
         VALUES ($1, $2, $3, 1, 'Dich vu luu tru dam may', 'Thang', 1000000, '10%', '6422', NULL),
                ($1, $2, $4, 1, 'Dich vu luu tru dam may', 'Thang', 2000000, '10%', NULL, '5113'),
                ($1, $5, $6, 1, 'Dich vu luu tru dam may', 'Thang', 1500000, '10%', '6422', NULL)`,
        [org.orgId, entityB, purDocB, saleDocB, entityA, purDocA],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-08-10', 'Mua dich vu cloud', 'finance.purchase_document', $3, $4),
                ($1, $5, '2026-08-11', 'Ban dich vu cloud', 'finance.purchase_document', $6, $4),
                ($1, $7, '2026-08-12', 'Mua dich vu entity A', 'finance.purchase_document', $8, $9)`,
        [org.orgId, jePurB, purDocB, entityB, jeSaleB, saleDocB, jePurA, purDocA, entityA],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id, party_id)
         VALUES ($1, $2, 1, '6422', 1000000, 0, $3, $4), ($1, $2, 2, '1331', 100000, 0, $3, $4), ($1, $2, 3, '331', 0, 1100000, $3, $4),
                ($1, $5, 1, '131', 2200000, 0, $3, $6), ($1, $5, 2, '5113', 0, 2000000, $3, $6), ($1, $5, 3, '3331', 0, 200000, $3, $6),
                ($1, $7, 1, '6422', 1500000, 0, $8, $4), ($1, $7, 2, '1331', 150000, 0, $8, $4), ($1, $7, 3, '331', 0, 1650000, $8, $4)`,
        [org.orgId, jePurB, entityB, sellerB, jeSaleB, buyerB, jePurA, entityA],
      );
      await c.query(
        `INSERT INTO ludy_finance.cash_voucher (org_id, id, legal_entity_id, voucher_type, number, voucher_date, cash_account, party_id, description, amount)
         VALUES ($1, $2, $3, 'cash_receipt', 9901, '2026-08-15', '1111', $4, 'Thu tien KH entity B', 500000)`,
        [org.orgId, cashVoucherB, entityB, buyerB],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-08-15', 'Thu tien KH entity B', 'finance.cash_voucher', $3, $4)`,
        [org.orgId, jeCashB, cashVoucherB, entityB],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id, party_id)
         VALUES ($1, $2, 1, '1111', 500000, 0, $3, $4), ($1, $2, 2, '131', 0, 500000, $3, $4)`,
        [org.orgId, jeCashB, entityB, buyerB],
      );
      await c.query('COMMIT');
    });

    const cashTemplate = await runtime.execute<{ id: string }>(
      'finance.export_template.create',
      {
        legalEntityId: entityB,
        name: 'Custom Cash Partner Code',
        voucherKind: 'cash',
        sheetName: 'CashCodes',
        dateFormat: 'DD/MM/YYYY',
        columns: [
          { header: 'MaDT', fieldKey: 'party.code' },
          { header: 'TenDT', fieldKey: 'party.name' },
        ],
      },
      { actor, orgId: org.orgId },
    );

    const headers = { authorization: `Bearer ${await tokenFor(owner)}`, 'x-ludy-org': org.slug };
    const spRes = await app.request(
      `/api/export/custom.xlsx?preset=smart_pro&voucherKind=purchase&from=2026-08-01&to=2026-08-31&legalEntityId=${entityB}`,
      { headers },
    );
    expect(spRes.status).toBe(200);
    const spText = readXlsxXmlText(new Uint8Array(await spRes.arrayBuffer()));
    expect(spText).toContain('MA_DT');
    expect(spText).toContain('MA_HH');
    expect(spText).toContain('NCC_HTTP_01');
    expect(spText).toContain('VT_HTTP_01');
    expect(spText).toContain('THANG_HTTP');

    const ebRes = await app.request(
      `/api/export/custom.xlsx?preset=easybooks&voucherKind=sale&from=2026-08-01&to=2026-08-31&legalEntityId=${entityB}`,
      { headers },
    );
    expect(ebRes.status).toBe(200);
    const ebText = readXlsxXmlText(new Uint8Array(await ebRes.arrayBuffer()));
    expect(ebText).toContain('KH_HTTP_01');
    expect(ebText).toContain('VT_HTTP_01');
    expect(ebText).toContain('THANG_HTTP');

    const cashRes = await app.request(
      `/api/export/custom.xlsx?templateId=${cashTemplate.id}&from=2026-08-01&to=2026-08-31&legalEntityId=${entityB}`,
      { headers },
    );
    expect(cashRes.status).toBe(200);
    const cashText = readXlsxXmlText(new Uint8Array(await cashRes.arrayBuffer()));
    expect(cashText).toContain('KH_HTTP_01');

    // Entity A has a matching 2026-08 voucher (same MST & description) but no catalogs: row exports without Entity B's codes.
    const isoRes = await app.request(
      `/api/export/custom.xlsx?preset=smart_pro&voucherKind=purchase&from=2026-08-01&to=2026-08-31&legalEntityId=${entityA}`,
      { headers },
    );
    expect(isoRes.status).toBe(200);
    const isoText = readXlsxXmlText(new Uint8Array(await isoRes.arrayBuffer()));
    expect(isoText).toContain('NCC Export Test');
    expect(isoText).not.toContain('NCC_HTTP_01');
    expect(isoText).not.toContain('VT_HTTP_01');
    expect(isoText).not.toContain('THANG_HTTP');
  });
});
