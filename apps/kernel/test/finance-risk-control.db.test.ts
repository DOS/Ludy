// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for MISA-style Risk Control hub query & RPC (Wave 70a, Issue #8125):
// verifies duplicate supplier invoice detection, >= 20M VND missing MST flag, voided doc exclusion,
// stale pending finance.% proposal detection, legal-entity isolation, and cross-org RLS isolation.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import type { FinanceRiskControlSummary } from '@ludy/kernel-contract';
import { Runtime, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-risk-control-8125';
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
  email: `${name}@risk-control-8125.test`,
  session: randomUUID(),
});

const suite = ADMIN ? describe : describe.skip;

suite('finance.risk_control.summary (#8125)', () => {
  const dbName = `ludy_test_risk_control_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let runtime: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();

  const ownerA = account('owner-a');
  const ownerB = account('owner-b');
  let orgA = { slug: '', orgId: '', userId: '', defaultEntityId: '', secondEntityId: '' };
  let orgB = { slug: '', orgId: '', userId: '', defaultEntityId: '' };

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

  async function seedParty(orgId: string, name: string, taxCode: string | null): Promise<string> {
    const id = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, tax_code)
         VALUES ($1, $2, 'organization', $3, $4)`,
        [orgId, id, name, taxCode],
      );
    });
    return id;
  }

  async function seedPurchaseDoc(params: {
    orgId: string;
    legalEntityId: string;
    partyId: string;
    invoiceNumber: string;
    invoiceDate: string;
    subtotal: string;
    vatAmount?: string;
    voided?: boolean;
  }): Promise<string> {
    const docId = randomUUID();
    const vat = params.vatAmount ?? '0';
    const total = String(BigInt(params.subtotal) + BigInt(vat));
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (
           org_id, id, party_id, invoice_series, invoice_number, invoice_date,
           currency, subtotal, vat_amount, total, direction, legal_entity_id
         ) VALUES ($1, $2, $3, 'C26TAA', $4, $5, 'VND', $6, $7, $8, 'purchase', $9)`,
        [
          params.orgId,
          docId,
          params.partyId,
          params.invoiceNumber,
          params.invoiceDate,
          params.subtotal,
          vat,
          total,
          params.legalEntityId,
        ],
      );
      const entryId = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (
           org_id, id, entry_date, description, source_type, source_id, legal_entity_id
         ) VALUES ($1, $2, $3, 'Risk control purchase test', 'finance.purchase_document', $4, $5)`,
        [params.orgId, entryId, params.invoiceDate, docId, params.legalEntityId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (
           org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id
         ) VALUES
           ($1, $2, 1, '6422', $3, '0', NULL, $4),
           ($1, $2, 2, '331', '0', $3, $5, $4)`,
        [params.orgId, entryId, total, params.legalEntityId, params.partyId],
      );
      if (params.voided) {
        const reversalId = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (
             org_id, id, entry_date, description, source_type, source_id, legal_entity_id, reverses_entry_id
           ) VALUES ($1, $2, $3, 'Void test', 'finance.journal_voucher', $4, $5, $6)`,
          [params.orgId, reversalId, params.invoiceDate, randomUUID(), params.legalEntityId, entryId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (
             org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id
           ) VALUES
             ($1, $2, 1, '6422', '0', $3, NULL, $4),
             ($1, $2, 2, '331', $3, '0', $5, $4)`,
          [params.orgId, reversalId, total, params.legalEntityId, params.partyId],
        );
        await c.query(
          `INSERT INTO ludy_finance.purchase_document_void (
             org_id, document_id, reversal_entry_id, reason, legal_entity_id
           ) VALUES ($1, $2, $3, 'Hủy hóa đơn thử nghiệm', $4)`,
          [params.orgId, docId, reversalId, params.legalEntityId],
        );
      }
      await c.query('COMMIT');
    });
    return docId;
  }

  async function seedProposal(params: {
    orgId: string;
    legalEntityId: string;
    approverId: string;
    command: string;
    title: string;
    daysAgo: number;
  }): Promise<string> {
    const id = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.proposal (
           org_id, id, legal_entity_id, kind, command, status, title, payload,
           eligible_approvers, authors, created_at
         ) VALUES (
           $1, $2, $3, 'finance.purchase', $4, 'pending', $5, '{}'::jsonb,
           ARRAY[$6::uuid], '[]'::jsonb, pg_catalog.now() - pg_catalog.make_interval(days => $7)
         )`,
        [params.orgId, id, params.legalEntityId, params.command, params.title, params.approverId, params.daysAgo],
      );
    });
    return id;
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
      { name: 'Cong ty Risco A', idempotencyKey: randomUUID() },
      null,
    );
    const createdB = await rpc(
      'org/create',
      await tokenFor(ownerB),
      { name: 'Cong ty Risco B', idempotencyKey: randomUUID() },
      null,
    );

    const orgAId = String(createdA.body.orgId);
    const orgBId = String(createdB.body.orgId);

    const info = await admin(async (c) => {
      const userA = (
        await c.query<{ user_id: string }>('SELECT user_id FROM ludy_kernel.tenant_member WHERE org_id = $1 LIMIT 1', [
          orgAId,
        ])
      ).rows[0]!.user_id;
      const userB = (
        await c.query<{ user_id: string }>('SELECT user_id FROM ludy_kernel.tenant_member WHERE org_id = $1 LIMIT 1', [
          orgBId,
        ])
      ).rows[0]!.user_id;
      const leA = (
        await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [
          orgAId,
        ])
      ).rows[0]!.id;
      const leA2 = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, is_default, created_by)
         VALUES ($1, $2, 'Chi nhanh 2', 'branch', false, $3)`,
        [orgAId, leA2, userA],
      );
      const leB = (
        await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [
          orgBId,
        ])
      ).rows[0]!.id;
      return { userA, userB, leA, leA2, leB };
    });

    orgA = {
      slug: String(createdA.body.slug),
      orgId: orgAId,
      userId: info.userA,
      defaultEntityId: info.leA,
      secondEntityId: info.leA2,
    };
    orgB = {
      slug: String(createdB.body.slug),
      orgId: orgBId,
      userId: info.userB,
      defaultEntityId: info.leB,
    };
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('detects duplicate invoices, >= 20M missing MST, stale finance proposals, and enforces org/entity isolation', async () => {
    const month = '2026-08';
    const vendorWithMst = await seedParty(orgA.orgId, 'NCC Minh Phat', '0312345678');
    const vendorNoMst = await seedParty(orgA.orgId, 'NCC Khong MST', null);

    // 1. Duplicate supplier invoice (normalized match) + 1 voided doc with same number (ignored)
    const dup1 = await seedPurchaseDoc({
      orgId: orgA.orgId,
      legalEntityId: orgA.defaultEntityId,
      partyId: vendorWithMst,
      invoiceNumber: ' 000456 ',
      invoiceDate: '2026-08-05',
      subtotal: '10000000',
    });
    const dup2 = await seedPurchaseDoc({
      orgId: orgA.orgId,
      legalEntityId: orgA.defaultEntityId,
      partyId: vendorWithMst,
      invoiceNumber: '000 456',
      invoiceDate: '2026-08-09',
      subtotal: '10000000',
    });
    await seedPurchaseDoc({
      orgId: orgA.orgId,
      legalEntityId: orgA.defaultEntityId,
      partyId: vendorWithMst,
      invoiceNumber: '000456',
      invoiceDate: '2026-08-11',
      subtotal: '5000000',
      voided: true,
    });

    // 2. High-value >= 20M VND missing MST + < 20M missing MST (ignored) + >= 20M voided (ignored)
    const highMissingId = await seedPurchaseDoc({
      orgId: orgA.orgId,
      legalEntityId: orgA.defaultEntityId,
      partyId: vendorNoMst,
      invoiceNumber: 'INV-22M',
      invoiceDate: '2026-08-14',
      subtotal: '20000000',
      vatAmount: '2000000',
    });
    await seedPurchaseDoc({
      orgId: orgA.orgId,
      legalEntityId: orgA.defaultEntityId,
      partyId: vendorNoMst,
      invoiceNumber: 'INV-15M',
      invoiceDate: '2026-08-14',
      subtotal: '15000000',
    });
    await seedPurchaseDoc({
      orgId: orgA.orgId,
      legalEntityId: orgA.defaultEntityId,
      partyId: vendorNoMst,
      invoiceNumber: 'INV-30M-VOID',
      invoiceDate: '2026-08-15',
      subtotal: '30000000',
      voided: true,
    });

    // 3. Stale pending finance proposal (10 days old) + fresh finance proposal (2 days old) + non-finance stale proposal
    const staleProposalId = await seedProposal({
      orgId: orgA.orgId,
      legalEntityId: orgA.defaultEntityId,
      approverId: orgA.userId,
      command: 'finance.purchase.record',
      title: 'Hoa don mua treo 10 ngay',
      daysAgo: 10,
    });
    await seedProposal({
      orgId: orgA.orgId,
      legalEntityId: orgA.defaultEntityId,
      approverId: orgA.userId,
      command: 'finance.voucher.record',
      title: 'Phieu chi moi 2 ngay',
      daysAgo: 2,
    });
    await seedProposal({
      orgId: orgA.orgId,
      legalEntityId: orgA.defaultEntityId,
      approverId: orgA.userId,
      command: 'hr.payroll.post',
      title: 'De xuat HR cu',
      daysAgo: 20,
    });

    // Query orgA default entity
    const resA = await rpc('financeRiskControl/summary', await tokenFor(ownerA), { month }, orgA.slug);
    expect(resA.status).toBe(200);
    const summaryA = resA.body as unknown as FinanceRiskControlSummary;
    expect(summaryA.legalEntityId).toBe(orgA.defaultEntityId);
    expect(summaryA.status).toBe('critical');
    expect(summaryA.severityCounts).toEqual({ high: 2, medium: 1, low: 0 });
    expect(summaryA.totalFindings).toBe(3);

    expect(summaryA.duplicateInvoices).toHaveLength(1);
    expect(summaryA.duplicateInvoices[0]?.count).toBe(2);
    expect(summaryA.duplicateInvoices[0]?.totalAmount).toBe('20000000');
    expect(new Set(summaryA.duplicateInvoices[0]?.documentIds)).toEqual(new Set([dup1, dup2]));

    expect(summaryA.highValueMissingTaxCode).toHaveLength(1);
    expect(summaryA.highValueMissingTaxCode[0]?.documentId).toBe(highMissingId);
    expect(summaryA.highValueMissingTaxCode[0]?.total).toBe('22000000');

    expect(summaryA.stalePendingProposals).toHaveLength(1);
    expect(summaryA.stalePendingProposals[0]?.proposalId).toBe(staleProposalId);
    expect(summaryA.stalePendingProposals[0]?.ageDays).toBeGreaterThanOrEqual(10);

    // Query orgA second legal entity -> clean
    const resA2 = await rpc(
      'financeRiskControl/summary',
      await tokenFor(ownerA),
      { month, legalEntityId: orgA.secondEntityId },
      orgA.slug,
    );
    expect(resA2.status).toBe(200);
    const summaryA2 = resA2.body as unknown as FinanceRiskControlSummary;
    expect(summaryA2.legalEntityId).toBe(orgA.secondEntityId);
    expect(summaryA2.status).toBe('clean');
    expect(summaryA2.totalFindings).toBe(0);

    // Cross-org isolation: ownerB in orgB gets clean summary (zero leakage from orgA)
    const resB = await rpc('financeRiskControl/summary', await tokenFor(ownerB), { month }, orgB.slug);
    expect(resB.status).toBe(200);
    const summaryB = resB.body as unknown as FinanceRiskControlSummary;
    expect(summaryB.status).toBe('clean');
    expect(summaryB.totalFindings).toBe(0);

    // Cross-org access denied: ownerB cannot query orgA's slug -> 403
    const crossRes = await rpc('financeRiskControl/summary', await tokenFor(ownerB), { month }, orgA.slug);
    expect(crossRes.status).toBe(403);
  });
});
