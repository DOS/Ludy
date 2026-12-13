// SPDX-License-Identifier: AGPL-3.0-only
// Real PostgreSQL 17 DB + HTTP tests for Foreign Contractor Tax (Circular 103/2014 & Form 01/NTNN; issue #8573 FCT-1):
// - RLS tenant isolation & legal entity scope
// - finance.fct.upsert / finance.fct.void / finance.fct.period (totals, candidate foreign purchase docs currency <> 'VND')
// - R3 posting via finance.journal_voucher.prepare ({ fct }) -> kernel.proposal.request -> kernel.proposal.approve:
//   - NET (TT133 -> Dr 6422 + Dr 1331 / Cr 33382), NET (TT99 -> Dr 6427 + Dr 1331 / Cr 33382), GROSS (Dr 331 / Cr 33382)
//   - NEVER credits 3334 or 33311
//   - Duplicate posting blocked, reserved [fct:<id>] hand-typed voucher blocked, atomic fct_assessment.status='posted'
// - fct_01_ntnn tax_filing_receipt integration
// - GET /api/export/fct-01ntnn.xlsx & GET /api/export/fct-01ntnn.xml auth, audit, and content checks.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { FctAssessmentViewContract, FctPeriodReportContract } from '@ludy/kernel-contract';
import { DomainError, Runtime, fileKey, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-fct-circular-103-0123456789';
const ISSUER = 'ludy-auth';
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

suite('finance.fct Circular 103/2014 & Form 01/NTNN (#8573)', () => {
  const dbName = `ludy_test_fct_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function signToken(subject: string, email: string): Promise<string> {
    return new SignJWT({ role: 'authenticated', email, aal: 'aal2', is_anonymous: false, session_id: randomUUID() })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setSubject(subject)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(SECRET));
  }

  async function createUser(name: string) {
    const subject = randomUUID();
    const email = `${name}-${randomUUID().slice(0, 8)}@fct.test`;
    const userId = await upsertIdentity(db, { issuer: ISSUER, subject, email, name });
    const token = await signToken(subject, email);
    return { userId, subject, email, token };
  }

  async function setupOrg(taxCode: string | null = '0312345678') {
    const owner = await createUser('owner');
    const member = await createUser('member');
    const created = await createOrg(rt, asUser(owner.userId), `Công ty FCT ${randomUUID().slice(0, 6)}`);
    const { orgId, slug } = created;
    await admin(async (c) => {
      if (taxCode) {
        await c.query('UPDATE ludy_kernel.tenant SET tax_code = $1, address = $2 WHERE org_id = $3', [taxCode, 'TP. HCM', orgId]);
      }
      await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member.userId]);
    });
    const entity = await admin(async (c) => {
      const r = await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]);
      return r.rows[0]?.id as string;
    });
    const partyId = await admin(async (c) => {
      const r = await c.query<{ id: string }>(
        "INSERT INTO ludy_kernel.party (org_id, kind, name, tax_code) VALUES ($1, 'organization', 'AWS Singapore Pte. Ltd.', '9999999999') RETURNING id",
        [orgId],
      );
      return r.rows[0]?.id as string;
    });
    return { orgId, slug, owner, member, entity, partyId };
  }

  async function approveProposal(orgId: string, proposalId: string, approverUserId: string) {
    const detail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(approverUserId), orgId });
    return rt.execute<{ journalEntryId: string; voucherId: string; code: string }>(
      'kernel.proposal.approve',
      { id: proposalId, revision: detail.revision },
      { actor: asMfa(approverUserId), orgId },
    );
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
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register({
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
    app = createHttpApp({ config, runtime: rt, store, authenticate: createAuthenticator(config, db), pool, aiEnabled: false });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [dbName]);
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  }, 60_000);

  it('upserts, lists candidates (currency <> VND), posts NET (TT133) & GROSS to TK 33382, blocks duplicates, and updates fct_assessment', async () => {
    const org = await setupOrg();

    // Seed one foreign USD purchase document and one VND purchase document in 2026-09 (each with its journal entry in the same transaction)
    const [foreignDocId, vndDocId] = await admin(async (c) => {
      await c.query('BEGIN');
      try {
        const f = await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.purchase_document
            (org_id, legal_entity_id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, exchange_rate, exchange_rate_source, foreign_subtotal, foreign_vat_amount, foreign_total, direction, created_by)
           VALUES ($1, $2, $3, 'INV', '0001', '2026-09-10', 'USD', 100000000, 0, 100000000, 25000, 'entered', 4000, 0, 4000, 'purchase', $4)
           RETURNING id`,
          [org.orgId, org.entity, org.partyId, org.owner.userId],
        );
        const fDocId = f.rows[0]?.id as string;
        const fEntry = await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, '2026-09-10', 'Foreign SaaS invoice', 'finance.purchase_document', $2, $3) RETURNING id`,
          [org.orgId, fDocId, org.entity],
        );
        const fEntryId = fEntry.rows[0]?.id as string;
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES ($1, $2, 1, '6422', 100000000, 0, NULL, $3), ($1, $2, 2, '331', 0, 100000000, $4, $3)`,
          [org.orgId, fEntryId, org.entity, org.partyId],
        );

        const v = await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.purchase_document
            (org_id, legal_entity_id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, created_by)
           VALUES ($1, $2, $3, '1C26TAA', '0002', '2026-09-12', 'VND', 5000000, 500000, 5500000, 'purchase', $4)
           RETURNING id`,
          [org.orgId, org.entity, org.partyId, org.owner.userId],
        );
        const vDocId = v.rows[0]?.id as string;
        const vEntry = await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, '2026-09-12', 'Domestic VND invoice', 'finance.purchase_document', $2, $3) RETURNING id`,
          [org.orgId, vDocId, org.entity],
        );
        const vEntryId = vEntry.rows[0]?.id as string;
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES ($1, $2, 1, '6422', 5000000, 0, NULL, $3), ($1, $2, 2, '1331', 500000, 0, NULL, $3), ($1, $2, 3, '331', 0, 5500000, $4, $3)`,
          [org.orgId, vEntryId, org.entity, org.partyId],
        );
        await c.query('COMMIT');
        return [fDocId, vDocId];
      } catch (error) {
        await c.query('ROLLBACK');
        throw error;
      }
    });
    expect(vndDocId).toBeTruthy();

    // Period query surfaces only the foreign purchase doc as unassessed candidate
    const before = await rt.query<FctPeriodReportContract>(
      'finance.fct.period',
      { period: '2026-09', legalEntityId: org.entity },
      { actor: asUser(org.owner.userId), orgId: org.orgId },
    );
    expect(before.candidates.map((c) => c.documentId)).toEqual([foreignDocId]);

    // Member cannot upsert (owner/admin only)
    await expect(
      rt.execute(
        'finance.fct.upsert',
        {
          period: '2026-09',
          legalEntityId: org.entity,
          purchaseDocumentId: foreignDocId,
          contractMode: 'net',
          serviceCategory: 'services_saas',
          currency: 'USD',
          foreignAmount: '4000.00',
          exchangeRate: '25000',
        },
        { actor: asUser(org.member.userId), orgId: org.orgId },
      ),
    ).rejects.toThrow(DomainError);

    // Owner creates NET assessment linked to foreignDocId (server calculates CIT=5,263,158, VAT=5,540,166)
    const netDraft = await rt.execute<FctAssessmentViewContract>(
      'finance.fct.upsert',
      {
        period: '2026-09',
        legalEntityId: org.entity,
        purchaseDocumentId: foreignDocId,
        contractMode: 'net',
        serviceCategory: 'services_saas',
        currency: 'USD',
        foreignAmount: '4000.00',
        exchangeRate: '25000',
        deductibleVat: true,
      },
      { actor: asUser(org.owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(netDraft.status).toBe('draft');
    expect(netDraft.partyId).toBe(org.partyId);
    expect(netDraft.citAmountVnd).toBe('5263158');
    expect(netDraft.vatAmountVnd).toBe('5540166');
    expect(netDraft.totalTaxVnd).toBe('10803324');

    // Duplicate active assessment for the same purchaseDocumentId is refused
    await expect(
      rt.execute(
        'finance.fct.upsert',
        {
          period: '2026-09',
          legalEntityId: org.entity,
          purchaseDocumentId: foreignDocId,
          contractMode: 'net',
          serviceCategory: 'services_saas',
          currency: 'USD',
          foreignAmount: '4000.00',
          exchangeRate: '25000',
        },
        { actor: asUser(org.owner.userId), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FCT_DOCUMENT_ALREADY_ASSESSED', status: 409 });

    // Hand-typed voucher carrying reserved [fct:<id>] key is refused
    await expect(
      rt.execute(
        'kernel.proposal.request',
        {
          command: 'finance.journal_voucher.record',
          input: {
            date: '2026-09-30',
            description: `Fake manual [fct:${netDraft.id}]`,
            legalEntityId: org.entity,
            lines: [
              { account: '6422', debit: '1000', credit: '0' },
              { account: '33382', debit: '0', credit: '1000' },
            ],
          },
        },
        { actor: asUser(org.member.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FCT_KEY_RESERVED', status: 422 });

    // R3 posting flow for NET assessment (TT133): member requests, owner approves with MFA
    const reqNet = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.journal_voucher.record',
        input: { fct: { assessmentId: netDraft.id, legalEntityId: org.entity } },
      },
      { actor: asUser(org.member.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const postedNet = await approveProposal(org.orgId, reqNet.proposalId, org.owner.userId);
    expect(postedNet.journalEntryId).toBeTruthy();

    // Verify journal lines: Dr 6422 (5263158), Dr 1331 (5540166), Cr 33382 (10803324) — NEVER 3334 or 33311
    const netLines = await admin(async (c) => {
      const r = await c.query<{ account_code: string; debit: string; credit: string }>(
        'SELECT account_code, debit::text, credit::text FROM ludy_finance.journal_line WHERE org_id = $1 AND entry_id = $2 ORDER BY line_no',
        [org.orgId, postedNet.journalEntryId],
      );
      return r.rows;
    });
    expect(netLines.map((l) => [l.account_code, Number(l.debit), Number(l.credit)])).toEqual([
      ['6422', 5263158, 0],
      ['1331', 5540166, 0],
      ['33382', 0, 10803324],
    ]);

    // Verify fct_assessment updated atomically to posted with journal_entry_id
    const afterNet = await rt.query<FctPeriodReportContract>(
      'finance.fct.period',
      { period: '2026-09', legalEntityId: org.entity },
      { actor: asUser(org.owner.userId), orgId: org.orgId },
    );
    expect(afterNet.candidates).toEqual([]);
    expect(afterNet.assessments[0]).toMatchObject({
      id: netDraft.id,
      status: 'posted',
      journalEntryId: postedNet.journalEntryId,
    });

    // Duplicate posting and voiding a posted assessment are refused
    await expect(
      rt.execute(
        'kernel.proposal.request',
        { command: 'finance.journal_voucher.record', input: { fct: { assessmentId: netDraft.id, legalEntityId: org.entity } } },
        { actor: asUser(org.member.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FCT_NOT_DRAFT', status: 409 });

    await expect(
      rt.execute('finance.fct.void', { id: netDraft.id, legalEntityId: org.entity }, { actor: asUser(org.owner.userId), orgId: org.orgId }),
    ).rejects.toMatchObject({ code: 'FCT_NOT_DRAFT', status: 409 });

    // GROSS assessment: Dr 331 (partyId) / Cr 33382
    const grossDraft = await rt.execute<FctAssessmentViewContract>(
      'finance.fct.upsert',
      {
        period: '2026-09',
        legalEntityId: org.entity,
        partyId: org.partyId,
        contractMode: 'gross',
        serviceCategory: 'software_royalty',
        currency: 'USD',
        foreignAmount: '1000.00',
        exchangeRate: '25000',
      },
      { actor: asUser(org.owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(grossDraft.citAmountVnd).toBe('2500000');
    expect(grossDraft.vatAmountVnd).toBe('0');

    const reqGross = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.journal_voucher.record', input: { fct: { assessmentId: grossDraft.id, legalEntityId: org.entity } } },
      { actor: asUser(org.member.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const postedGross = await approveProposal(org.orgId, reqGross.proposalId, org.owner.userId);
    const grossLines = await admin(async (c) => {
      const r = await c.query<{ account_code: string; debit: string; credit: string; party_id: string | null }>(
        'SELECT account_code, debit::text, credit::text, party_id FROM ludy_finance.journal_line WHERE org_id = $1 AND entry_id = $2 ORDER BY line_no',
        [org.orgId, postedGross.journalEntryId],
      );
      return r.rows;
    });
    expect(grossLines.map((l) => [l.account_code, Number(l.debit), Number(l.credit), l.party_id])).toEqual([
      ['331', 2500000, 0, org.partyId],
      ['33382', 0, 2500000, null],
    ]);

    // Draft void works cleanly
    const toVoid = await rt.execute<FctAssessmentViewContract>(
      'finance.fct.upsert',
      {
        period: '2026-09',
        legalEntityId: org.entity,
        contractMode: 'net',
        serviceCategory: 'loan_interest',
        currency: 'USD',
        foreignAmount: '500.00',
        exchangeRate: '25000',
      },
      { actor: asUser(org.owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const voided = await rt.execute<{ id: string; status: string }>(
      'finance.fct.void',
      { id: toVoid.id, legalEntityId: org.entity },
      { actor: asUser(org.owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(voided).toEqual({ id: toVoid.id, status: 'voided' });
  });

  it('posts NET under Circular 99 (TT99) to Dr 6427 + Dr 1331 / Cr 33382', async () => {
    const org = await setupOrg();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from, created_by)
         VALUES ($1, $2, 'tt99', '2026.1', '2026-01-01', $3)`,
        [org.orgId, org.entity, org.owner.userId],
      );
    });
    const draft = await rt.execute<FctAssessmentViewContract>(
      'finance.fct.upsert',
      {
        period: '2026-09',
        legalEntityId: org.entity,
        contractMode: 'net',
        serviceCategory: 'services_saas',
        currency: 'USD',
        foreignAmount: '1000.00',
        exchangeRate: '25000',
        deductibleVat: true,
      },
      { actor: asUser(org.owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const req = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.journal_voucher.record', input: { fct: { assessmentId: draft.id, legalEntityId: org.entity } } },
      { actor: asUser(org.member.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const posted = await approveProposal(org.orgId, req.proposalId, org.owner.userId);
    const lines = await admin(async (c) => {
      const r = await c.query<{ account_code: string; debit: string; credit: string }>(
        'SELECT account_code, debit::text, credit::text FROM ludy_finance.journal_line WHERE org_id = $1 AND entry_id = $2 ORDER BY line_no',
        [org.orgId, posted.journalEntryId],
      );
      return r.rows;
    });
    expect(lines.map((l) => [l.account_code, Number(l.debit), Number(l.credit)])).toEqual([
      ['6427', 1315789, 0],
      ['1331', 1385042, 0],
      ['33382', 0, 2700831],
    ]);
  });

  it('records fct_01_ntnn tax filing receipt, enforces tenant isolation, and serves /api/export/fct-01ntnn.{xlsx,xml}', async () => {
    const orgA = await setupOrg('0312345678');
    const orgB = await setupOrg(null);

    await rt.execute(
      'finance.fct.upsert',
      {
        period: '2026-09',
        legalEntityId: orgA.entity,
        partyId: orgA.partyId,
        contractMode: 'net',
        serviceCategory: 'services_saas',
        currency: 'USD',
        foreignAmount: '2000.00',
        exchangeRate: '25000',
      },
      { actor: asUser(orgA.owner.userId), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    // Record fct_01_ntnn tax filing receipt
    const pdfBytes = new TextEncoder().encode('%PDF-1.4 fct receipt');
    const fileSha256 = createHash('sha256').update(pdfBytes).digest('hex');
    const fileId = randomUUID();
    const key = fileKey(orgA.orgId, fileSha256);
    await store.put(key, pdfBytes);
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.file (org_id, id, filename, content_type, size_bytes, storage_key, sha256, source, created_by)
         VALUES ($1, $2, '01ntnn-2026-09.pdf', 'application/pdf', $3, $4, $5, 'upload', $6)`,
        [orgA.orgId, fileId, pdfBytes.byteLength, key, fileSha256, orgA.owner.userId],
      );
    });
    await rt.execute(
      'finance.tax_filing_receipt.record',
      {
        legalEntityId: orgA.entity,
        period: '2026-09',
        returnKind: 'fct_01_ntnn',
        fileId,
        fileSha256,
        fileName: '01ntnn-2026-09.pdf',
        contentType: 'application/pdf',
        receiptNumber: 'TB-NTNN-01',
        submittedOn: '2026-10-10',
      },
      { actor: asMfa(orgA.owner.userId), orgId: orgA.orgId },
    );

    const periodA = await rt.query<FctPeriodReportContract>(
      'finance.fct.period',
      { period: '2026-09', legalEntityId: orgA.entity },
      { actor: asUser(orgA.owner.userId), orgId: orgA.orgId },
    );
    expect(periodA.filingLifecycle).toBe('receipt_stored');
    expect(periodA.receipt?.receiptNumber).toBe('TB-NTNN-01');

    // Tenant B sees zero of Tenant A's assessments
    const periodB = await rt.query<FctPeriodReportContract>(
      'finance.fct.period',
      { period: '2026-09', legalEntityId: orgB.entity },
      { actor: asUser(orgB.owner.userId), orgId: orgB.orgId },
    );
    expect(periodB.assessments).toEqual([]);

    // Unauthenticated export -> 401
    const unauth = await app.request('/api/export/fct-01ntnn.xlsx?period=2026-09', { headers: { 'x-ludy-org': orgA.slug } });
    expect(unauth.status).toBe(401);

    // Cross-org outsider -> 403/404
    const crossOrg = await app.request('/api/export/fct-01ntnn.xml?period=2026-09', {
      headers: { authorization: `Bearer ${orgB.owner.token}`, 'x-ludy-org': orgA.slug },
    });
    expect([403, 404]).toContain(crossOrg.status);

    // Org B without tax code -> 422 TAX_CODE_REQUIRED on XML
    const noTax = await app.request('/api/export/fct-01ntnn.xml?period=2026-09', {
      headers: { authorization: `Bearer ${orgB.owner.token}`, 'x-ludy-org': orgB.slug },
    });
    expect(noTax.status).toBe(422);

    // Org A Excel export -> 200 + audit row
    const xlsxRes = await app.request(`/api/export/fct-01ntnn.xlsx?period=2026-09&legalEntityId=${orgA.entity}`, {
      headers: { authorization: `Bearer ${orgA.owner.token}`, 'x-ludy-org': orgA.slug },
    });
    expect(xlsxRes.status).toBe(200);
    expect(xlsxRes.headers.get('content-type')).toContain('spreadsheetml.sheet');
    expect((await xlsxRes.arrayBuffer()).byteLength).toBeGreaterThan(100);

    // Org A XML export -> 200 + escaped HTKK 01/NTNN XML + audit row
    const xmlRes = await app.request(`/api/export/fct-01ntnn.xml?period=2026-09&legalEntityId=${orgA.entity}`, {
      headers: { authorization: `Bearer ${orgA.owner.token}`, 'x-ludy-org': orgA.slug },
    });
    expect(xmlRes.status).toBe(200);
    expect(xmlRes.headers.get('content-type')).toContain('application/xml');
    const xmlText = await xmlRes.text();
    expect(xmlText).toContain('<maTKhai>01/NTNN</maTKhai>');
    expect(xmlText).toContain('<mst>0312345678</mst>');
    expect(xmlText).toContain('<tenNhaThau>AWS Singapore Pte. Ltd.</tenNhaThau>');

    const audits = await admin(async (c) => {
      const r = await c.query<{ detail: { format: string } }>(
        `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.fct.export' AND outcome = 'ok' ORDER BY occurred_at`,
        [orgA.orgId],
      );
      return r.rows.map((x) => x.detail.format);
    });
    expect(audits).toEqual(['xlsx', 'htkk_01ntnn_xml']);
  });
});
