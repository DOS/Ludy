// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for finance.tax.form_01_tndn query & RPC (Wave 70d, Issue #8128):
// verifies purchases without invoice & zero VAT are included, purchases with invoice number or VAT > 0
// are excluded, voided purchases are excluded, and cross-org + legal-entity RLS isolation holds.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import { Runtime, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-form-01-tndn-8128';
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
}

const account = (name: string): Account => ({
  subject: randomUUID(),
  email: `${name}@form01tndn-8128.test`,
  session: randomUUID(),
});

const suite = ADMIN ? describe : describe.skip;

suite('finance.tax.form_01_tndn (#8128)', () => {
  const dbName = `ludy_test_form01tndn_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let runtime: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();

  const ownerA = account('owner-a');
  const ownerB = account('owner-b');
  let orgA = { slug: '', orgId: '', defaultEntityId: '', secondEntityId: '' };
  let orgB = { slug: '', orgId: '', defaultEntityId: '' };

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function tokenFor(who: Account) {
    return new SignJWT({
      role: 'authenticated',
      email: who.email,
      session_id: who.session,
      aal: 'aal1',
      is_anonymous: false,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  }

  async function rpc(path: string, token: string, input: unknown, slug: string | null) {
    const response = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...(slug ? { 'x-ludy-org': slug } : {}),
      },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const body = (await response.json().catch(() => null)) as ({ json?: unknown } & Record<string, unknown>) | null;
    return { status: response.status, body: (body && 'json' in body ? body.json : body) as Record<string, unknown> };
  }

  async function seedParty(params: {
    orgId: string;
    name: string;
    address?: string | null;
    taxCode?: string | null;
  }): Promise<string> {
    const partyId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, address, tax_code)
         VALUES ($1, $2, 'person', $3, $4, $5)`,
        [params.orgId, partyId, params.name, params.address ?? null, params.taxCode ?? null],
      );
    });
    return partyId;
  }

  async function seedPurchaseDoc(params: {
    orgId: string;
    legalEntityId: string;
    partyId: string;
    invoiceNumber: string;
    invoiceSeries?: string;
    invoiceDate: string;
    subtotal: string;
    vatAmount: string;
    total: string;
    direction?: 'purchase' | 'sale';
    lines?: Array<{ description: string; quantity?: string | null; unitPrice?: string | null; amount: string }>;
    voided?: boolean;
  }): Promise<string> {
    const docId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (
           org_id, id, party_id, invoice_series, invoice_number, invoice_date,
           currency, subtotal, vat_amount, total, direction, legal_entity_id
         ) VALUES ($1, $2, $3, $4, $5, $6, 'VND', $7, $8, $9, $10, $11)`,
        [
          params.orgId,
          docId,
          params.partyId,
          params.invoiceSeries ?? '',
          params.invoiceNumber,
          params.invoiceDate,
          params.subtotal,
          params.vatAmount,
          params.total,
          params.direction ?? 'purchase',
          params.legalEntityId,
        ],
      );
      if (params.lines) {
        for (let i = 0; i < params.lines.length; i += 1) {
          const line = params.lines[i]!;
          await c.query(
            `INSERT INTO ludy_finance.purchase_line (
               org_id, document_id, line_no, description, quantity, unit_price, amount, debit_account, legal_entity_id
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, '6422', $8)`,
            [
              params.orgId,
              docId,
              i + 1,
              line.description,
              line.quantity ?? null,
              line.unitPrice ?? null,
              line.amount,
              params.legalEntityId,
            ],
          );
        }
      }
      const origEntryId = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, $3, 'Seeded document entry', 'finance.purchase_document', $4, $5)`,
        [params.orgId, origEntryId, params.invoiceDate, docId, params.legalEntityId],
      );
      if (params.direction === 'sale') {
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES ($1, $2, 1, '131', $3, 0, $5, $4), ($1, $2, 2, '511', 0, $3, NULL, $4)`,
          [params.orgId, origEntryId, params.total, params.legalEntityId, params.partyId],
        );
      } else {
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES ($1, $2, 1, '6422', $3, 0, NULL, $4), ($1, $2, 2, '331', 0, $3, $5, $4)`,
          [params.orgId, origEntryId, params.total, params.legalEntityId, params.partyId],
        );
      }
      if (params.voided) {
        const revEntryId = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id, reverses_entry_id)
           VALUES ($1, $2, $3, 'Void purchase', 'finance.journal_voucher', $4, $5, $6)`,
          [params.orgId, revEntryId, params.invoiceDate, randomUUID(), params.legalEntityId, origEntryId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES ($1, $2, 1, '6422', 0, $3, NULL, $4), ($1, $2, 2, '331', $3, 0, $5, $4)`,
          [params.orgId, revEntryId, params.total, params.legalEntityId, params.partyId],
        );
        await c.query(
          `INSERT INTO ludy_finance.purchase_document_void (org_id, document_id, reversal_entry_id, reason, legal_entity_id)
           VALUES ($1, $2, $3, 'Voided in test', $4)`,
          [params.orgId, docId, revEntryId, params.legalEntityId],
        );
      }
      await c.query('COMMIT');
    });
    return docId;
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

    const login = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = username;
      url.password = password;
      return url.toString();
    };
    const appUrl = login('ludy_app', 'test-app-pw');
    pool = createPool({ connectionString: appUrl, max: 6 });
    db = createDb(pool);
    runtime = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });

    const config = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });
    app = createHttpApp({
      config,
      runtime,
      store,
      authenticate: createAuthenticator(config, db),
      pool,
      aiEnabled: false,
    });

    for (const who of [ownerA, ownerB]) {
      expect((await rpc('me/get', await tokenFor(who), undefined, null)).status).toBe(200);
    }

    const createdA = await rpc(
      'org/create',
      await tokenFor(ownerA),
      { name: 'Cong ty A 01TNDN', idempotencyKey: randomUUID() },
      null,
    );
    const createdB = await rpc(
      'org/create',
      await tokenFor(ownerB),
      { name: 'Cong ty B 01TNDN', idempotencyKey: randomUUID() },
      null,
    );

    const orgAId = String(createdA.body.orgId);
    const orgBId = String(createdB.body.orgId);

    const entityInfo = await admin(async (c) => {
      const userA = (
        await c.query<{ user_id: string }>(
          'SELECT user_id FROM ludy_kernel.tenant_member WHERE org_id = $1 LIMIT 1',
          [orgAId],
        )
      ).rows[0]!.user_id;
      const leA = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgAId],
        )
      ).rows[0]!.id;
      const leA2 = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, is_default, created_by)
         VALUES ($1, $2, 'Chi nhanh 2', 'branch', false, $3)`,
        [orgAId, leA2, userA],
      );
      const leB = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgBId],
        )
      ).rows[0]!.id;
      return { leA, leA2, leB };
    });

    orgA = {
      slug: String(createdA.body.slug),
      orgId: orgAId,
      defaultEntityId: entityInfo.leA,
      secondEntityId: entityInfo.leA2,
    };
    orgB = {
      slug: String(createdB.body.slug),
      orgId: orgBId,
      defaultEntityId: entityInfo.leB,
    };
  });

  afterAll(async () => {
    await pool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('includes non-voided purchases without invoice & zero VAT, excludes invoiced/VAT/voided/sales, and isolates tenants', async () => {
    const sellerComplete = await seedParty({
      orgId: orgA.orgId,
      name: 'Nguyen Van An',
      address: 'Xa Tan Phu, Dong Nai',
      taxCode: '079090001234',
    });
    const sellerIncomplete = await seedParty({
      orgId: orgA.orgId,
      name: 'Tran Thi Binh',
      address: null,
      taxCode: null,
    });
    const sellerWithInv = await seedParty({
      orgId: orgA.orgId,
      name: 'Cong ty Co Hoa Don',
      address: 'Quan 1, TP.HCM',
      taxCode: '0312345678',
    });
    const sellerVoided = await seedParty({
      orgId: orgA.orgId,
      name: 'Nguoi Ban Da Huy',
      address: 'Quan 2, TP.HCM',
    });
    const sellerOtherEntity = await seedParty({
      orgId: orgA.orgId,
      name: 'Nguoi Ban Chi Nhanh 2',
      address: 'Da Nang',
    });
    const sellerOrgB = await seedParty({
      orgId: orgB.orgId,
      name: 'Nguoi Ban Org B',
      address: 'Ha Noi',
      taxCode: '0101234567',
    });

    // 1. Eligible: blank invoice_number, zero VAT, non-voided, with line items.
    const eligibleDoc1 = await seedPurchaseDoc({
      orgId: orgA.orgId,
      legalEntityId: orgA.defaultEntityId,
      partyId: sellerComplete,
      invoiceNumber: '   ',
      invoiceDate: '2026-04-05',
      subtotal: '1200000',
      vatAmount: '0',
      total: '1200000',
      lines: [
        { description: 'Nong san tuoi', quantity: '10', unitPrice: '120000', amount: '1200000' },
      ],
    });

    // 2. Eligible: empty invoice_number, zero VAT, no lines (falls back to doc total), missing seller address/ID.
    const eligibleDoc2 = await seedPurchaseDoc({
      orgId: orgA.orgId,
      legalEntityId: orgA.defaultEntityId,
      partyId: sellerIncomplete,
      invoiceNumber: '',
      invoiceDate: '2026-04-12',
      subtotal: '500000',
      vatAmount: '0',
      total: '500000',
    });

    // 3. Excluded: has invoice_number.
    await seedPurchaseDoc({
      orgId: orgA.orgId,
      legalEntityId: orgA.defaultEntityId,
      partyId: sellerWithInv,
      invoiceNumber: '0000123',
      invoiceSeries: 'C26TAA',
      invoiceDate: '2026-04-08',
      subtotal: '2000000',
      vatAmount: '0',
      total: '2000000',
    });

    // 4. Excluded: VAT > 0 even if invoice_number is blank.
    await seedPurchaseDoc({
      orgId: orgA.orgId,
      legalEntityId: orgA.defaultEntityId,
      partyId: sellerWithInv,
      invoiceNumber: '',
      invoiceSeries: 'VATONLY',
      invoiceDate: '2026-04-09',
      subtotal: '1000000',
      vatAmount: '100000',
      total: '1100000',
    });

    // 5. Excluded: voided purchase without invoice.
    await seedPurchaseDoc({
      orgId: orgA.orgId,
      legalEntityId: orgA.defaultEntityId,
      partyId: sellerVoided,
      invoiceNumber: '',
      invoiceDate: '2026-04-10',
      subtotal: '800000',
      vatAmount: '0',
      total: '800000',
      voided: true,
    });

    // 6. Excluded: sale document without invoice.
    await seedPurchaseDoc({
      orgId: orgA.orgId,
      legalEntityId: orgA.defaultEntityId,
      partyId: sellerComplete,
      invoiceNumber: '',
      invoiceSeries: 'SALE',
      invoiceDate: '2026-04-11',
      subtotal: '900000',
      vatAmount: '0',
      total: '900000',
      direction: 'sale',
    });

    // 7. Excluded from default entity: belongs to secondEntityId in Org A.
    const secondEntityDoc = await seedPurchaseDoc({
      orgId: orgA.orgId,
      legalEntityId: orgA.secondEntityId,
      partyId: sellerOtherEntity,
      invoiceNumber: '',
      invoiceDate: '2026-04-15',
      subtotal: '400000',
      vatAmount: '0',
      total: '400000',
      lines: [{ description: 'Chi nhanh 2 item', quantity: '1', unitPrice: '400000', amount: '400000' }],
    });

    // 8. Excluded from Org A: belongs to Org B (cross-org RLS check).
    const orgBDoc = await seedPurchaseDoc({
      orgId: orgB.orgId,
      legalEntityId: orgB.defaultEntityId,
      partyId: sellerOrgB,
      invoiceNumber: '',
      invoiceDate: '2026-04-16',
      subtotal: '750000',
      vatAmount: '0',
      total: '750000',
      lines: [{ description: 'Org B item', quantity: '3', unitPrice: '250000', amount: '750000' }],
    });

    // Query Org A default entity
    const resA = await rpc(
      'financeTax/form01Tndn',
      await tokenFor(ownerA),
      { from: '2026-04-01', to: '2026-04-30' },
      orgA.slug,
    );
    expect(resA.status).toBe(200);
    expect(resA.body.legalEntityId).toBe(orgA.defaultEntityId);
    expect(resA.body.rowCount).toBe(2);
    expect(resA.body.totalAmount).toBe('1700000');
    expect(resA.body.missingSellerInfoCount).toBe(1);
    expect(resA.body.truncated).toBe(false);
    const rowsA = resA.body.rows as Array<Record<string, unknown>>;
    expect(rowsA.map((r) => r.documentId)).toEqual([eligibleDoc1, eligibleDoc2]);
    expect(rowsA[0]?.sellerAddressOrId).toBe('Xa Tan Phu, Dong Nai - 079090001234');
    expect(rowsA[0]?.missingSellerInfo).toBe(false);
    expect(rowsA[1]?.missingSellerInfo).toBe(true);

    // Query Org A second entity
    const resA2 = await rpc(
      'financeTax/form01Tndn',
      await tokenFor(ownerA),
      { from: '2026-04-01', to: '2026-04-30', legalEntityId: orgA.secondEntityId },
      orgA.slug,
    );
    expect(resA2.status).toBe(200);
    expect(resA2.body.rowCount).toBe(1);
    expect(resA2.body.totalAmount).toBe('400000');
    const rowsA2 = resA2.body.rows as Array<Record<string, unknown>>;
    expect(rowsA2[0]?.documentId).toBe(secondEntityDoc);

    // Query Org B: only sees Org B data, zero leakage from Org A
    const resB = await rpc(
      'financeTax/form01Tndn',
      await tokenFor(ownerB),
      { from: '2026-04-01', to: '2026-04-30' },
      orgB.slug,
    );
    expect(resB.status).toBe(200);
    expect(resB.body.rowCount).toBe(1);
    expect(resB.body.totalAmount).toBe('750000');
    const rowsB = resB.body.rows as Array<Record<string, unknown>>;
    expect(rowsB[0]?.documentId).toBe(orgBDoc);
  });
});
