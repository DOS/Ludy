// SPDX-License-Identifier: AGPL-3.0-only
// Product flow DB test suite for Accounting Partner Connect Slice 2 (/partner/v1/*; #11760, Refs #11267, ADR-0070).
// Covers all 11 endpoints end-to-end against real Postgres, validating every response against
// @ludy/kernel-contract Zod DTO schemas, decimal-string money fields, bounded cursor pagination,
// idempotent write execution via Runtime.execute(), and synchronous partner_access_audit recording.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import {
  zPartnerBankLinesResponse,
  zPartnerDocumentRequestCreateResponse,
  zPartnerDocumentRequestsListResponse,
  zPartnerDossiersResponse,
  zPartnerOrgProfileResponse,
  zPartnerProposalCreateResponse,
  zPartnerProposalsListResponse,
  zPartnerSyncDeltaResponse,
  zPartnerTaxSnapshotsResponse,
  zPartnerTrialBalanceResponse,
  zPartnerVouchersResponse,
} from '@ludy/kernel-contract';
import { financeCommands, financeQueries, type OwnerTaxBriefPeriodResult } from '@ludy/mod-finance';
import { BlobNotFoundError, Runtime, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createOauthServer } from '../src/oauth-server.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './invariant/fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-partner-api-s2-flow-secret-0123456789';
const ISSUER = 'ludy-auth-partner-s2-flow';
const suite = ADMIN ? describe : describe.skip;

class MemoryStore implements BlobStore {
  readonly storage = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array): Promise<string> {
    this.storage.set(key, new Uint8Array(bytes));
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string): Promise<Uint8Array> {
    const bytes = this.storage.get(key);
    if (!bytes) throw new BlobNotFoundError(key);
    return bytes;
  }
  async getRange(key: string, start: number, end: number): Promise<Uint8Array> {
    return (await this.get(key)).subarray(start, end + 1);
  }
  async delete(key: string): Promise<void> {
    this.storage.delete(key);
  }
}

const challengeOf = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');
const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });

suite('Accounting Partner Connect Slice 2 /partner/v1/* product flow (#11760, ADR-0070)', () => {
  const dbName = `ludy_test_partner_s2_flow_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let server: Server;
  let base = '';
  let partnerResource = '';
  const accounts = new Map<string, { subject: string; email: string; session: string }>();
  let orgId = '';
  let legalEntityId = '';
  let ownerUserId = '';
  let bankLineId1 = '';
  let bankLineId2 = '';
  let cashVoucherId = '';
  let foreignDocId = '';
  let orgSlug = '';
  let partnerAccess = '';
  let partnerGrantId = '';
  let sharedRuntime: Runtime;

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: adminUrl }, dbIds);
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function jwt(name: string) {
    let who = accounts.get(name);
    if (!who) {
      who = { subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@partner-s2-flow.test`, session: randomUUID() };
      accounts.set(name, who);
    }
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      role: 'authenticated',
      email: who.email,
      session_id: who.session,
      is_anonymous: false,
      aal: 'aal2',
      amr: [{ method: 'totp', timestamp: now }],
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  }

  const asBrowser = async (name: string) => ({
    authorization: `Bearer ${await jwt(name)}`,
    'content-type': 'application/json',
  });

  const cookiesOf = (response: Response) =>
    response.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const dbBase = new URL(ADMIN as string);
    dbBase.pathname = `/${dbName}`;
    adminUrl = dbBase.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds.roleName('ludy_app');
    appUrl.password = 'test-app-pw';
    pool = createDbPool({ connectionString: appUrl.toString(), max: 8 }, dbIds);
    const db = createDb(pool);
    const port = await freePort();
    base = `http://localhost:${port}`;
    partnerResource = `${base}/partner/v1`;
    const pair = await generateKeyPair('ES256', { extractable: true });
    const jwk = { ...(await exportJWK(pair.privateKey)), kid: 'partner-s2-flow-key-1', alg: 'ES256', use: 'sig' };
    const config = loadConfig({
      DATABASE_URL: appUrl.toString(),
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
      PUBLIC_URL: base,
      OAUTH_SERVER: 'on',
      OAUTH_JWKS: JSON.stringify({ keys: [jwk] }),
      OAUTH_COOKIE_KEYS: 'partner-s2-flow-cookie-0123456789-abcdef',
      MCP_GRANT_PER_MINUTE: '120',
      OAUTH_REGISTER_PER_MINUTE: '1000',
      OAUTH_REGISTER_GLOBAL_PER_MINUTE: '1000',
      MCP_ALLOWED_ORIGINS: 'https://allowed.example.com',
    });
    const runtime = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
    sharedRuntime = runtime;
    const oauth = await createOauthServer(config, (fn) => runtime.orgless(fn));
    const app = createHttpApp({
      config,
      oauth,
      runtime,
      store: new MemoryStore(),
      authenticate: createAuthenticator(config, db),
      pool,
      aiEnabled: false,
    });
    server = serve({ fetch: app.fetch, port, hostname: '127.0.0.1' }) as unknown as Server;
    await new Promise((resolve) => setTimeout(resolve, 100));

    // Create org via RPC
    const createRes = await fetch(`${base}/api/rpc/org/create`, {
      method: 'POST',
      headers: await asBrowser('owner'),
      body: JSON.stringify({ json: { name: 'Partner Flow SME Co', idempotencyKey: randomUUID() } }),
    });
    expect(createRes.status).toBe(200);
    const created = ((await createRes.json()) as { json: { orgId: string; slug: string } }).json;
    orgId = created.orgId;
    orgSlug = created.slug;

    // Seed realistic finance records via admin connection
    await admin(async (c) => {
      const le = await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`, [orgId]);
      legalEntityId = le.rows[0]!.id;
      const usr = await c.query<{ user_id: string }>(`SELECT user_id FROM ludy_kernel.tenant_member WHERE org_id = $1 LIMIT 1`, [orgId]);
      ownerUserId = usr.rows[0]!.user_id;

      // Seed 2 bank lines
      const importId = randomUUID();
      const bl1 = await c.query<{ id: string }>(
        `INSERT INTO ludy_finance.bank_line (org_id, legal_entity_id, import_id, position, bank_account, value_date, description, amount, created_by)
         VALUES ($1, $2, $3, 1, '1121', '2026-05-10', 'Supplier transfer A', '-1500000', $4) RETURNING id`,
        [orgId, legalEntityId, importId, ownerUserId],
      );
      bankLineId1 = bl1.rows[0]!.id;

      const bl2 = await c.query<{ id: string }>(
        `INSERT INTO ludy_finance.bank_line (org_id, legal_entity_id, import_id, position, bank_account, value_date, description, amount, created_by)
         VALUES ($1, $2, $3, 2, '1121', '2026-05-12', 'Customer receipt B', '2500000', $4) RETURNING id`,
        [orgId, legalEntityId, importId, ownerUserId],
      );
      bankLineId2 = bl2.rows[0]!.id;

      // Seed a cash voucher + balanced journal entry inside one transaction so deferred triggers pass
      await c.query('BEGIN');
      try {
        const cv = await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.cash_voucher (org_id, legal_entity_id, voucher_type, number, voucher_date, cash_account, description, amount, created_by)
           VALUES ($1, $2, 'bank_debit', 1, '2026-05-10', '1121', 'Supplier payment A', '1500000', $3) RETURNING id`,
          [orgId, legalEntityId, ownerUserId],
        );
        cashVoucherId = cv.rows[0]!.id;

        const je = await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.journal_entry (org_id, legal_entity_id, entry_date, source_type, source_id, description, created_by)
           VALUES ($1, $2, '2026-05-10', 'finance.cash_voucher', $3, 'Supplier payment A', $4) RETURNING id`,
          [orgId, legalEntityId, cashVoucherId, ownerUserId],
        );
        const entryId = je.rows[0]!.id;
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, legal_entity_id, entry_id, line_no, account_code, debit, credit, memo)
           VALUES ($1, $2, $3, 1, '6422', '1500000', '0', 'Expense'),
                  ($1, $2, $3, 2, '1121', '0', '1500000', 'Bank')`,
          [orgId, legalEntityId, entryId],
        );

        // Seed a foreign-currency purchase bill (USD 1,000 booked at 25,000 VND/USD)
        const party = await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.party (org_id, kind, name)
           VALUES ($1, 'organization', 'Global SaaS Vendor') RETURNING id`,
          [orgId],
        );
        const pd = await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.purchase_document (org_id, legal_entity_id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, exchange_rate, exchange_rate_source, foreign_subtotal, foreign_vat_amount, foreign_total, direction, created_by)
           VALUES ($1, $2, $3, 'INV', 'USD-001', '2026-05-11', 'USD', '25000000', '0', '25000000', '25000', 'entered', '1000', '0', '1000', 'purchase', $4) RETURNING id`,
          [orgId, legalEntityId, party.rows[0]!.id, ownerUserId],
        );
        foreignDocId = pd.rows[0]!.id;
        const jeFx = await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.journal_entry (org_id, legal_entity_id, entry_date, source_type, source_id, description, created_by)
           VALUES ($1, $2, '2026-05-11', 'finance.purchase_document', $3, 'Foreign SaaS bill', $4) RETURNING id`,
          [orgId, legalEntityId, foreignDocId, ownerUserId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, legal_entity_id, entry_id, line_no, account_code, debit, credit, memo)
           VALUES ($1, $2, $3, 1, '6422', '25000000', '0', 'SaaS'),
                  ($1, $2, $3, 2, '331', '0', '25000000', 'Payable')`,
          [orgId, legalEntityId, jeFx.rows[0]!.id],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }

      // Seed VAT return snapshot (status = filed requires source per vat_return_filed_figures)
      await c.query(
        `INSERT INTO ludy_finance.vat_return_filed (org_id, legal_entity_id, period, status, source, carried_in_amount, deductible_amount, carried_out_amount, marked_by)
         VALUES ($1, $2, '2026-Q2', 'filed', 'entered', '0', '150000', '0', $3)`,
        [orgId, legalEntityId, ownerUserId],
      );

      // Seed owner tax confirmation (risk_level IN ('R2','R3') and real brief_snapshot structure)
      await c.query(
        `INSERT INTO ludy_finance.owner_tax_confirmation (org_id, legal_entity_id, period, ledger_fingerprint, brief_sha256, brief_snapshot, confirmed_by, risk_level)
         VALUES ($1, $2, '2026-05', $3, $4, '{"vat":{"outputVat":"250000","inputVat":"150000","carriedIn":"0","deductible":"150000","ledger3331Balance":"100000","ledger133Balance":"0","payable":"100000"},"cit":{"householdExempt":false,"quarter":"2026-Q2","ratePercent":"20","estimatedQuarter":"2000000","ledger3334Balance":"2000000","payable":"2000000"}}'::jsonb, $5, 'R2')`,
        [orgId, legalEntityId, 'a'.repeat(64), 'b'.repeat(64), ownerUserId],
      );
    });

    // Connect partner client with all 4 scopes
    const redirect = 'http://127.0.0.1:39994/callback';
    const regRes = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'External Practice Suite',
        redirect_uris: [redirect],
        application_type: 'native',
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      }),
    });
    expect(regRes.status).toBe(201);
    const clientId = String(((await regRes.json()) as { client_id: string }).client_id);
    const verifier = randomBytes(32).toString('base64url');
    const allScopes = [
      'finance:partner:read',
      'finance:partner:dossier',
      'finance:partner:doc-request',
      'finance:partner:propose',
    ];
    const authUrl = new URL(`${base}/oauth/authorize`);
    authUrl.search = new URLSearchParams({
      client_id: clientId,
      response_type: 'code',
      redirect_uri: redirect,
      resource: partnerResource,
      scope: allScopes.join(' '),
      code_challenge: challengeOf(verifier),
      code_challenge_method: 'S256',
      state: 'st-flow',
    }).toString();
    const started = await fetch(authUrl, { redirect: 'manual' });
    expect(started.status).toBe(303);
    const uid = new URL(started.headers.get('location') ?? '', base).pathname.split('/').pop() as string;
    const cookie = cookiesOf(started);
    const consentRes = await fetch(`${base}/oauth/interaction/${uid}/consent`, {
      method: 'POST',
      headers: { ...(await asBrowser('owner')), cookie },
      body: JSON.stringify({ decision: 'approve', orgId, partnerScopes: allScopes, duration: '30d' }),
    });
    expect(consentRes.status).toBe(200);
    const consentBody = (await consentRes.json()) as { redirectTo: string };
    const resumed = await fetch(consentBody.redirectTo, {
      redirect: 'manual',
      headers: { cookie: `${cookie}; ${cookiesOf(consentRes)}` },
    });
    const code = new URL(resumed.headers.get('location') ?? 'http://none/', base).searchParams.get('code') ?? '';
    const tokRes = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirect,
        code_verifier: verifier,
        client_id: clientId,
        resource: partnerResource,
      }).toString(),
    });
    expect(tokRes.status).toBe(200);
    partnerAccess = String(((await tokRes.json()) as { access_token: string }).access_token);
    partnerGrantId = await admin(async (c) => {
      const r = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.partner_grant WHERE org_id = $1 AND client_id = $2 AND revoked_at IS NULL`,
        [orgId, clientId],
      );
      return r.rows[0]!.id;
    });
  }, 120_000);

  afterAll(async () => {
    server?.close();
    await pool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  const authHeaders = () => ({ authorization: `Bearer ${partnerAccess}`, 'content-type': 'application/json' });

  it('serves all 7 read endpoints with valid @ludy/kernel-contract DTOs and pagination', async () => {
    // 1. GET /partner/v1/org
    const orgRes = await fetch(`${base}/partner/v1/org`, { headers: authHeaders() });
    expect(orgRes.status).toBe(200);
    const orgDto = zPartnerOrgProfileResponse.parse(await orgRes.json());
    expect(orgDto.orgId).toBe(orgId);
    expect(orgDto.baseCurrency).toBe('VND');

    // 2. GET /partner/v1/ledger/trial-balance
    const tbRes = await fetch(`${base}/partner/v1/ledger/trial-balance?fromDate=2026-05-01&toDate=2026-05-31`, {
      headers: authHeaders(),
    });
    expect(tbRes.status).toBe(200);
    const tbDto = zPartnerTrialBalanceResponse.parse(await tbRes.json());
    expect(tbDto.totals.movementDebit).toBe('26500000');
    expect(tbDto.totals.movementCredit).toBe('26500000');

    // 3. GET /partner/v1/vouchers (includes both VND cash voucher and USD foreign-currency bill)
    const vouchersRes = await fetch(`${base}/partner/v1/vouchers?fromDate=2026-05-01&toDate=2026-05-31`, {
      headers: authHeaders(),
    });
    expect(vouchersRes.status).toBe(200);
    const vouchersDto = zPartnerVouchersResponse.parse(await vouchersRes.json());
    expect(vouchersDto.items.some((v) => v.id === cashVoucherId && v.currency === 'VND' && v.total === '1500000')).toBe(true);
    expect(vouchersDto.items.some((v) => v.id === foreignDocId && v.currency === 'USD' && v.total === '1000')).toBe(true);

    // 4. GET /partner/v1/bank-lines (with bounded pagination limit=1)
    const blPage1Res = await fetch(`${base}/partner/v1/bank-lines?limit=1`, { headers: authHeaders() });
    expect(blPage1Res.status).toBe(200);
    const blPage1 = zPartnerBankLinesResponse.parse(await blPage1Res.json());
    expect(blPage1.items.length).toBe(1);
    expect(blPage1.hasMore).toBe(true);
    expect(blPage1.nextCursor).not.toBeNull();

    const blPage2Res = await fetch(`${base}/partner/v1/bank-lines?limit=1&cursor=${encodeURIComponent(blPage1.nextCursor!)}`, {
      headers: authHeaders(),
    });
    expect(blPage2Res.status).toBe(200);
    const blPage2 = zPartnerBankLinesResponse.parse(await blPage2Res.json());
    expect(blPage2.items.length).toBe(1);
    expect(blPage2.items[0]!.id).not.toBe(blPage1.items[0]!.id);

    // 5. GET /partner/v1/tax/snapshots (also verifies limit=1 pagination across VAT + CIT sharing same confirmation id)
    const taxPage1Res = await fetch(`${base}/partner/v1/tax/snapshots?limit=1`, { headers: authHeaders() });
    expect(taxPage1Res.status).toBe(200);
    const taxPage1 = zPartnerTaxSnapshotsResponse.parse(await taxPage1Res.json());
    expect(taxPage1.items.length).toBe(1);
    expect(taxPage1.hasMore).toBe(true);
    const taxPage2Res = await fetch(`${base}/partner/v1/tax/snapshots?limit=1&cursor=${encodeURIComponent(taxPage1.nextCursor!)}`, {
      headers: authHeaders(),
    });
    expect(taxPage2Res.status).toBe(200);
    const taxPage2 = zPartnerTaxSnapshotsResponse.parse(await taxPage2Res.json());
    expect(taxPage2.items.length).toBe(1);
    const bothTax = [...taxPage1.items, ...taxPage2.items];
    expect(
      bothTax.some(
        (t) =>
          t.taxType === 'vat' &&
          t.period === '2026-05' &&
          t.taxableBase === null &&
          t.outputTax === '250000' &&
          t.netPayable === '100000',
      ),
    ).toBe(true);
    expect(
      bothTax.some(
        (t) =>
          t.taxType === 'cit' &&
          t.period === '2026-Q2' &&
          t.taxableBase === null &&
          t.outputTax === '2000000' &&
          t.netPayable === '2000000',
      ),
    ).toBe(true);

    // 6. GET /partner/v1/sync/delta
    const deltaRes = await fetch(`${base}/partner/v1/sync/delta?limit=50`, { headers: authHeaders() });
    expect(deltaRes.status).toBe(200);
    const deltaDto = zPartnerSyncDeltaResponse.parse(await deltaRes.json());
    expect(deltaDto.events.some((e) => e.entityType === 'bank_line' && e.entityId === bankLineId1)).toBe(true);

    // 7. GET /partner/v1/dossiers
    const dossierRes = await fetch(`${base}/partner/v1/dossiers?fiscalYear=2026`, { headers: authHeaders() });
    expect(dossierRes.status).toBe(200);
    const dossierDto = zPartnerDossiersResponse.parse(await dossierRes.json());
    expect(dossierDto.items.some((d) => d.periodLabel === '2026-05' && d.readinessStatus === 'ready')).toBe(true);
  });

  it('executes document-requests and proposals via Runtime.execute() with idempotency and audit trail', async () => {
    // 8 & 9. POST + GET /partner/v1/document-requests (with idempotency replay)
    const docReqBody = JSON.stringify({
      idempotencyKey: 'doc-req-idem-1',
      legalEntityId,
      bankLineIds: [bankLineId2],
      recipientName: 'Ops Manager',
      note: 'Please upload VAT invoice for receipt B',
    });
    const docCreate1 = await fetch(`${base}/partner/v1/document-requests`, {
      method: 'POST',
      headers: authHeaders(),
      body: docReqBody,
    });
    expect(docCreate1.status).toBe(201);
    const docDto1 = zPartnerDocumentRequestCreateResponse.parse(await docCreate1.json());
    expect(docDto1.request.openItemCount).toBe(1);

    const docCreate2 = await fetch(`${base}/partner/v1/document-requests`, {
      method: 'POST',
      headers: authHeaders(),
      body: docReqBody,
    });
    expect(docCreate2.status).toBe(201);
    const docDto2 = zPartnerDocumentRequestCreateResponse.parse(await docCreate2.json());
    expect(docDto2.request.id).toBe(docDto1.request.id);

    const docListRes = await fetch(`${base}/partner/v1/document-requests`, { headers: authHeaders() });
    expect(docListRes.status).toBe(200);
    const docListDto = zPartnerDocumentRequestsListResponse.parse(await docListRes.json());
    expect(docListDto.items.some((r) => r.id === docDto1.request.id)).toBe(true);

    // 10. POST /partner/v1/proposals/journal
    const journalPropRes = await fetch(`${base}/partner/v1/proposals/journal`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        idempotencyKey: 'journal-prop-1',
        legalEntityId,
        entryDate: '2026-05-20',
        currency: 'VND',
        description: 'Accrued audit fee',
        lines: [
          { lineNo: 1, accountCode: '6422', debit: '1000000', credit: '0', memo: 'Audit fee' },
          { lineNo: 2, accountCode: '335', debit: '0', credit: '1000000', memo: 'Accrual' },
        ],
      }),
    });
    expect(journalPropRes.status).toBe(201);
    const journalPropDto = zPartnerProposalCreateResponse.parse(await journalPropRes.json());
    expect(journalPropDto.proposal.kind).toBe('journal');
    expect(journalPropDto.proposal.status).toBe('pending_approval');
    expect(journalPropDto.proposal.totalAmount).toBe('1000000');

    // Reserved [CUSTOMS:...] tags (both well-formed and malformed) are refused on partner journal proposals.
    for (const [key, desc] of [
      ['journal-customs-wellformed', 'Spoof [CUSTOMS:33312:2026-05]'],
      ['journal-customs-malformed', 'Spoof [CUSTOMS:GNT1702:x]'],
    ] as const) {
      const customsSpoofRes = await fetch(`${base}/partner/v1/proposals/journal`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          idempotencyKey: key,
          legalEntityId,
          entryDate: '2026-05-20',
          currency: 'VND',
          description: desc,
          lines: [
            { lineNo: 1, accountCode: '6422', debit: '1000000', credit: '0', memo: 'Spoof' },
            { lineNo: 2, accountCode: '335', debit: '0', credit: '1000000', memo: 'Spoof' },
          ],
        }),
      });
      expect(customsSpoofRes.status).toBe(403);
    }

    // 11. POST /partner/v1/proposals/reconciliation
    const reconPropRes = await fetch(`${base}/partner/v1/proposals/reconciliation`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        idempotencyKey: 'recon-prop-1',
        legalEntityId,
        bankLineId: bankLineId1,
        voucherId: cashVoucherId,
        matchedAmount: '1500000',
        currency: 'VND',
        note: 'Match bank debit to supplier payment voucher',
      }),
    });
    expect(reconPropRes.status).toBe(201);
    const reconPropDto = zPartnerProposalCreateResponse.parse(await reconPropRes.json());
    expect(reconPropDto.proposal.kind).toBe('reconciliation');
    expect(reconPropDto.proposal.status).toBe('pending_approval');
    expect(reconPropDto.proposal.totalAmount).toBe('1500000');

    // 12. GET /partner/v1/proposals
    const propsListRes = await fetch(`${base}/partner/v1/proposals`, { headers: authHeaders() });
    expect(propsListRes.status).toBe(200);
    const propsListDto = zPartnerProposalsListResponse.parse(await propsListRes.json());
    expect(propsListDto.items.some((p) => p.id === journalPropDto.proposal.id)).toBe(true);
    expect(propsListDto.items.some((p) => p.id === reconPropDto.proposal.id)).toBe(true);

    // Approve both partner proposals as the human owner via /api/rpc/proposal/approve
    const ownerHeaders = { ...(await asBrowser('owner')), 'x-ludy-org': orgSlug };
    const approveJournalRes = await fetch(`${base}/api/rpc/inbox/approve`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ json: { id: journalPropDto.proposal.id, revision: 1, idempotencyKey: randomUUID() } }),
    });
    expect(approveJournalRes.status).toBe(200);

    const approveReconRes = await fetch(`${base}/api/rpc/inbox/approve`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ json: { id: reconPropDto.proposal.id, revision: 1, idempotencyKey: randomUUID() } }),
    });
    expect(approveReconRes.status).toBe(200);

    // Verify bank line is now linked after human approval
    const linkCount = await admin(async (c) => {
      const r = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ludy_finance.bank_line_voucher_link WHERE org_id = $1 AND bank_line_id = $2 AND voucher_id = $3 AND unlinked_at IS NULL`,
        [orgId, bankLineId1, cashVoucherId],
      );
      return r.rows[0]?.n ?? 0;
    });
    expect(linkCount).toBe(1);

    // Verify synchronous audit rows recorded for this grant
    const auditRows = await admin(async (c) => {
      const r = await c.query<{ endpoint: string; http_status: number }>(
        `SELECT endpoint, http_status FROM ludy_finance.partner_access_audit WHERE org_id = $1 AND grant_id = $2`,
        [orgId, partnerGrantId],
      );
      return r.rows;
    });
    expect(auditRows.length).toBeGreaterThanOrEqual(13);
    expect(auditRows.some((r) => r.endpoint === '/partner/v1/proposals/journal' && r.http_status === 201)).toBe(true);
    expect(auditRows.some((r) => r.endpoint === '/partner/v1/proposals/reconciliation' && r.http_status === 201)).toBe(true);
  });

  it('returns real taxableBase when present in brief_snapshot and null when unavailable', async () => {
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_finance.owner_tax_confirmation (org_id, legal_entity_id, period, ledger_fingerprint, brief_sha256, brief_snapshot, confirmed_by, risk_level)
         VALUES ($1, $2, '2026-06', $3, $4, '{"vat":{"taxableBase":"2500000.00","outputVat":"250000","inputVat":"150000","carriedIn":"0","deductible":"150000","ledger3331Balance":"100000","ledger133Balance":"0","payable":"100000"},"cit":{"householdExempt":false,"quarter":"2026-Q3","ratePercent":"20","taxableBase":"10000000","estimatedQuarter":"2000000","ledger3334Balance":"2000000","payable":"2000000"}}'::jsonb, $5, 'R2')`,
        [orgId, legalEntityId, 'c'.repeat(64), 'd'.repeat(64), ownerUserId],
      );
    });

    const vatRes = await fetch(`${base}/partner/v1/tax/snapshots?period=2026-06&taxType=vat`, { headers: authHeaders() });
    expect(vatRes.status).toBe(200);
    const vatDto = zPartnerTaxSnapshotsResponse.parse(await vatRes.json());
    expect(vatDto.items).toHaveLength(1);
    expect(vatDto.items[0]!.taxableBase).toBe('2500000');
    expect(vatDto.items[0]!.outputTax).toBe('250000');
    expect(vatDto.items[0]!.netPayable).toBe('100000');

    const citRes = await fetch(`${base}/partner/v1/tax/snapshots?period=2026-Q3&taxType=cit`, { headers: authHeaders() });
    expect(citRes.status).toBe(200);
    const citDto = zPartnerTaxSnapshotsResponse.parse(await citRes.json());
    expect(citDto.items).toHaveLength(1);
    expect(citDto.items[0]!.taxableBase).toBe('10000000');
    expect(citDto.items[0]!.outputTax).toBe('2000000');
    expect(citDto.items[0]!.netPayable).toBe('2000000');

    // Original 2026-05 confirmation without taxableBase still returns null, never fabricated "0".
    const legacyRes = await fetch(`${base}/partner/v1/tax/snapshots?period=2026-05&taxType=vat`, { headers: authHeaders() });
    expect(legacyRes.status).toBe(200);
    const legacyDto = zPartnerTaxSnapshotsResponse.parse(await legacyRes.json());
    expect(legacyDto.items).toHaveLength(1);
    expect(legacyDto.items[0]!.taxableBase).toBeNull();
  });

  it('persists real taxableBase on finance.tax_brief.confirm and returns it via GET /partner/v1/tax/snapshots (#11955)', async () => {
    const partyId = randomUUID();
    const saleDocId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_kernel.party (org_id, id, kind, name, tax_code)
           VALUES ($1, $2, 'organization', 'KH Partner Tax Brief', '0312345678')`,
          [orgId, partyId],
        );
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (
            org_id, id, legal_entity_id, party_id, direction, invoice_series, invoice_number, invoice_date,
            currency, subtotal, vat_amount, total, payment_method, created_by
          ) VALUES ($1, $2, $3, $4, 'sale', '1C26TAA', '0009901', '2026-08-15', 'VND', '40000000', '3000000', '43000000', 'CK', $5)`,
          [orgId, saleDocId, legalEntityId, partyId, ownerUserId],
        );
        // Mixed 10% taxable (30,000,000) + KCT non-taxable (10,000,000): VAT taxableBase must exclude KCT -> 30,000,000.
        await c.query(
          `INSERT INTO ludy_finance.purchase_tax_rate (org_id, document_id, row_no, vat_rate, taxable_amount, vat_amount, legal_entity_id) VALUES
            ($1, $2, 1, '10', '30000000', '3000000', $3),
            ($1, $2, 2, 'KCT', '10000000', '0', $3)`,
          [orgId, saleDocId, legalEntityId],
        );
        const entryId = (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id)
             VALUES ($1, '2026-08-15', 'August sale invoice', 'finance.purchase_document', $2, $3) RETURNING id`,
            [orgId, saleDocId, legalEntityId],
          )
        ).rows[0]!.id;
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, legal_entity_id, entry_id, line_no, account_code, debit, credit) VALUES
            ($1, $2, $3, 1, '131', '43000000', '0'),
            ($1, $2, $3, 2, '5111', '0', '40000000'),
            ($1, $2, $3, 3, '33311', '0', '3000000')`,
          [orgId, legalEntityId, entryId],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    const ownerActor = {
      type: 'user' as const,
      userId: ownerUserId,
      sessionId: accounts.get('owner')!.session,
      aal: 'aal2' as const,
      mfaAt: Math.floor(Date.now() / 1000),
    };
    const brief = await sharedRuntime.query<OwnerTaxBriefPeriodResult>(
      'finance.tax_brief.period',
      { period: '2026-08', legalEntityId },
      { actor: ownerActor, orgId },
    );
    // VAT taxableBase excludes KCT (10,000,000) -> 30,000,000.
    expect(brief.vat.taxableBase).toBe('30000000');
    // CIT taxableBase offsets Q2 loss (-27,500,000: 1.5M + 25M + 1M audit fee) against Q3 profit (+40,000,000) -> 12,500,000.
    expect(brief.cit.taxableBase).toBe('12500000');

    await sharedRuntime.execute(
      'finance.tax_brief.confirm',
      {
        period: '2026-08',
        legalEntityId,
        ledgerFingerprint: brief.ledgerFingerprint,
        briefSha256: brief.briefSha256,
      },
      { actor: ownerActor, orgId },
    );

    const vatRes = await fetch(`${base}/partner/v1/tax/snapshots?period=2026-08&taxType=vat`, { headers: authHeaders() });
    expect(vatRes.status).toBe(200);
    const vatDto = zPartnerTaxSnapshotsResponse.parse(await vatRes.json());
    expect(vatDto.items).toHaveLength(1);
    expect(vatDto.items[0]!.taxableBase).toBe('30000000');
    expect(vatDto.items[0]!.outputTax).toBe('3000000');

    const citRes = await fetch(`${base}/partner/v1/tax/snapshots?period=2026-Q3&taxType=cit`, { headers: authHeaders() });
    expect(citRes.status).toBe(200);
    const citDto = zPartnerTaxSnapshotsResponse.parse(await citRes.json());
    expect(citDto.items).toHaveLength(1);
    expect(citDto.items[0]!.taxableBase).toBe('12500000');
    expect(citDto.items[0]!.outputTax).toBe(brief.cit.estimatedQuarter);
  });
});
