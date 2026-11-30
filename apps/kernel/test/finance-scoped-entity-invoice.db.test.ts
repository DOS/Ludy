// SPDX-License-Identifier: AGPL-3.0-only
// Invoice sale/purchase classification and approval for a member scoped to one legal entity (#2569, from #2567) on
// PostgreSQL 17: a member limited to entity X (le_scope) does not see the other legal entity rows under RLS, yet the
// org's own tax code (the default entity's) and other entities' codes still read as another entity's sales when
// uploaded in X (refused with SALE_OTHER_ENTITY, never booked as a sale in X), intercompany invoices where X is the
// buyer read and approve cleanly as purchases in X, and a stale purchase proposal followed by creating a legal entity
// carrying that tax code is refused on approval with OWN_INVOICE.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import type { ExtractClient } from '@ludy/extract-contract';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import type { BookEntity } from '@ludy/kernel-contract';
import { Runtime, fileKey, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { enterpriseCheckDigit } from '@ludy/l10n-vn';
import { extractAndPropose, financeCommands, financeQueries, type PurchaseVoucher, type VatReport } from '@ludy/mod-finance';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { contextToken } from './context-token.ts';
import { inProcessExtract } from './extract-service.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const FIXTURE = readFileSync(new URL('../../extract/test/fixtures/einvoice-basic.xml', import.meta.url)).toString('utf8');
const SECRET = 'test-only-jwt-secret-for-scoped-entity-invoice-0123456789';
const ISSUER = 'ludy-auth';

// Synthetic codes from the XML fixture (checksum-invalid by design; see tools/ci/pii-scan.mjs).
const DEFAULT_ENTITY_CODE = '0101234564';
const STRANGER_CODE = '0309876546';

function enterpriseTaxCode(firstNine: string): string {
  const digit = enterpriseCheckDigit(firstNine);
  if (digit === null) throw new Error(`Invalid tax code prefix: ${firstNine}`);
  return `${firstNine}${digit}`;
}

const ENTITY_X_CODE = enterpriseTaxCode('030123456');
const ENTITY_Y_CODE = enterpriseTaxCode('030222222');
const LATE_ENTITY_CODE = enterpriseTaxCode('030333333');
const LATE_DEFAULT_CODE = enterpriseTaxCode('030444444');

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

interface InboxDetail {
  id: string;
  status: string;
  revision: number;
  direction: string | null;
  legalEntityId: string | null;
  canApprove: boolean;
  approveReason: string;
  payload: {
    direction?: string;
    seller: { taxCode: string | null };
    buyer: { taxCode: string | null };
    checks: Array<{ id: string }>;
  };
}

interface InboxItem {
  id: string;
  direction: string | null;
  legalEntityId: string | null;
}

const suite = ADMIN ? describe : describe.skip;

suite('scoped member entity invoice reading and approval (#2569)', () => {
  const dbName = `ludy_test_scoped_entity_invoice_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let runtime: Runtime;
  let workerRuntime: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();
  let extract: ExtractClient;

  const owner: Account = { subject: randomUUID(), email: 'owner@scoped-entity.test', session: randomUUID(), userId: '' };
  const adminUser: Account = { subject: randomUUID(), email: 'admin@scoped-entity.test', session: randomUUID(), userId: '' };
  const scopedMember: Account = { subject: randomUUID(), email: 'scoped-x@scoped-entity.test', session: randomUUID(), userId: '' };

  let org = { slug: '', orgId: '' };
  let defaultEntity = '';
  let entityX = '';
  let entityY = '';

  const asUser = (who: Account) => ({ type: 'user' as const, userId: who.userId, aal: 'aal1' as const, sessionId: who.session });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function tokenFor(who: Account, options: { mfa?: boolean } = {}) {
    const now = Math.floor(Date.now() / 1000);
    const mfa = options.mfa ? { aal: 'aal2', amr: [{ method: 'totp', timestamp: now }] } : {};
    return new SignJWT({ role: 'authenticated', email: who.email, session_id: who.session, aal: 'aal1', is_anonymous: false, ...mfa })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  }

  async function rpc<T = Record<string, unknown>>(
    path: string,
    who: Account,
    input: unknown,
    slug: string | null = org.slug,
    options: { mfa?: boolean } = {},
  ): Promise<{ status: number; body: T }> {
    const response = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await tokenFor(who, options)}`,
        'content-type': 'application/json',
        ...(slug ? { 'x-ludy-org': slug } : {}),
      },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const body = (await response.json().catch(() => null)) as ({ json?: unknown } & Record<string, unknown>) | null;
    return { status: response.status, body: (body && 'json' in body ? body.json : body) as T };
  }

  function invoiceXml(number: string, options: { sellerTaxCode?: string; buyerTaxCode?: string | null } = {}): Uint8Array {
    let xml = FIXTURE.replace('<SHDon>1234</SHDon>', `<SHDon>${number}</SHDon>`);
    xml = xml.replace(`<MST>${DEFAULT_ENTITY_CODE}</MST>`, '<MST>__SELLER_MST__</MST>');
    xml = xml.replace(`<MST>${STRANGER_CODE}</MST>`, '<MST>__BUYER_MST__</MST>');
    xml = xml.replace('<MST>__SELLER_MST__</MST>', `<MST>${options.sellerTaxCode ?? DEFAULT_ENTITY_CODE}</MST>`);
    xml = xml.replace(
      '<MST>__BUYER_MST__</MST>',
      options.buyerTaxCode === null ? '' : `<MST>${options.buyerTaxCode ?? STRANGER_CODE}</MST>`,
    );
    return new TextEncoder().encode(xml);
  }

  async function ingest(who: Account, bytes: Uint8Array, legalEntityId?: string): Promise<string> {
    const sha256 = sha256Hex(bytes);
    const storageKey = fileKey(org.orgId, sha256);
    const generation = await store.put(storageKey, bytes);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: 'hd.xml',
        contentType: 'application/xml',
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey,
        generation,
        source: 'upload',
        ...(legalEntityId !== undefined ? { legalEntityId } : {}),
      },
      { actor: asUser(who), orgId: org.orgId },
    );
    return fileId;
  }

  async function uploadAndExtract(who: Account, bytes: Uint8Array, legalEntityId?: string): Promise<string> {
    const fileId = await ingest(who, bytes, legalEntityId);
    const extracted = await extractAndPropose({ runtime: workerRuntime, store, extractor: null, extract, today: () => '2026-10-13' }, org.orgId, fileId);
    if (!extracted.proposalId) throw new Error('expected extraction to create a proposal');
    return extracted.proposalId;
  }

  const approveRpc = (who: Account, proposalId: string) =>
    rpc<{ documentId?: string; journalEntryId?: string; code?: string }>('inbox/approve', who, {
      acceptUnverifiedSignature: true,
      id: proposalId,
      revision: 1,
      idempotencyKey: randomUUID(),
    }, org.slug, { mfa: true });

  const approveManyRpc = (who: Account, ids: string[]) =>
    rpc<{ results: Array<{ id: string; outcome: string; code?: string }> }>('inbox/approveMany', who, {
      items: ids.map((id) => ({ id, revision: 1, acceptUnverifiedSignature: true })),
      idempotencyKey: randomUUID(),
    }, org.slug, { mfa: true });

  beforeAll(async () => {
    extract = inProcessExtract();
    const root = new pg.Client({ connectionString: ADMIN });
    try {
      await root.connect();
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end().catch(() => undefined);
    }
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
    appUrl = login('ludy_app', 'test-app-pw');
    pool = createPool({ connectionString: appUrl, max: 4 });
    const db: Db = createDb(pool);
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 2 });
    const register = (target: Db, sessions = false) =>
      new Runtime(target, { manifests: TEST_MANIFESTS, ...(sessions ? { sessions: createSessionStatusSource('off'), stepUp: 'required' } : {}) }).register({
        commands: [...kernelCommands, ...financeCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
      });
    runtime = register(db, true);
    workerRuntime = register(createDb(workerPool));
    const config = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });
    app = createHttpApp({ config, runtime, store, authenticate: createAuthenticator(config, db), pool, aiEnabled: false });

    for (const who of [owner, adminUser, scopedMember]) {
      const me = await rpc<{ userId: string }>('me/get', who, undefined, null);
      expect(me.status).toBe(200);
      who.userId = me.body.userId;
    }

    const created = await rpc<{ orgId: string; slug: string }>('org/create', owner, {
      name: 'Công ty Đa Pháp Nhân',
      idempotencyKey: randomUUID(),
    }, null);
    expect(created.status).toBe(200);
    org = { slug: created.body.slug, orgId: created.body.orgId };

    const taxSet = await rpc<{ taxCode: string | null }>('org/setTaxCode', owner, { taxCode: DEFAULT_ENTITY_CODE });
    expect(taxSet).toMatchObject({ status: 200, body: { taxCode: DEFAULT_ENTITY_CODE } });

    defaultEntity = String(
      (await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [org.orgId]))).rows[0]?.id,
    );

    const createdX = await rpc<{ id: string; taxCode: string | null }>('legalEntities/create', owner, {
      name: 'Pháp nhân X',
      kind: 'company',
      taxCode: ENTITY_X_CODE,
      parentId: null,
    });
    expect(createdX).toMatchObject({ status: 200, body: { taxCode: ENTITY_X_CODE } });
    entityX = createdX.body.id;

    const createdY = await rpc<{ id: string; taxCode: string | null }>('legalEntities/create', owner, {
      name: 'Pháp nhân Y',
      kind: 'company',
      taxCode: ENTITY_Y_CODE,
      parentId: null,
    });
    expect(createdY).toMatchObject({ status: 200, body: { taxCode: ENTITY_Y_CODE } });
    entityY = createdY.body.id;

    const adminInvite = await rpc<{ acceptPath: string }>('org/invite', owner, { email: adminUser.email, role: 'admin' }, org.slug, { mfa: true });
    expect(adminInvite.status).toBe(200);
    expect((await rpc('invites/accept', adminUser, { token: adminInvite.body.acceptPath.split('#')[1] }, null)).status).toBe(200);

    const scopedInvite = await rpc<{ acceptPath: string }>(
      'org/invite',
      owner,
      { email: scopedMember.email, role: 'member', legalEntityIds: [entityX] },
      org.slug,
      { mfa: true },
    );
    expect(scopedInvite.status).toBe(200);
    expect((await rpc('invites/accept', scopedMember, { token: scopedInvite.body.acceptPath.split('#')[1] }, null)).status).toBe(200);
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    try {
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await root.end().catch(() => undefined);
    }
  });

  it('refuses approving another entity sale uploaded in X by a scoped member (SALE_OTHER_ENTITY) while RLS hides other entities', async () => {
    // Under PostgreSQL RLS, the scoped member sees only entity X (never defaultEntity or entityY), while the org's
    // own tax code on ludy_kernel.tenant remains readable.
    const visibleEntities = await runtime.query<BookEntity[]>('finance.legal_entities.list', {}, { actor: asUser(scopedMember), orgId: org.orgId });
    expect(visibleEntities.map((e) => ({ id: e.id, taxCode: e.taxCode }))).toEqual([{ id: entityX, taxCode: ENTITY_X_CODE }]);
    expect((await rpc<{ taxCode: string | null }>('org/get', scopedMember, undefined)).body.taxCode).toBe(DEFAULT_ENTITY_CODE);

    const rlsClient = new pg.Client({ connectionString: appUrl });
    await rlsClient.connect();
    try {
      await rlsClient.query('BEGIN');
      await rlsClient.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [org.orgId, contextToken(scopedMember.userId, org.orgId)]);
      const scopeRows = await rlsClient.query<{ scope: string[] }>('SELECT ludy_kernel.ctx_le_scope() AS scope');
      expect(scopeRows.rows[0]?.scope).toEqual([entityX]);
      const tenantRows = await rlsClient.query<{ tax_code: string | null }>('SELECT tax_code FROM ludy_kernel.tenant WHERE org_id = $1', [org.orgId]);
      expect(tenantRows.rows).toEqual([{ tax_code: DEFAULT_ENTITY_CODE }]);
      const entityRows = await rlsClient.query<{ id: string; tax_code: string | null }>('SELECT id, tax_code FROM ludy_kernel.legal_entity WHERE org_id = $1', [org.orgId]);
      expect(entityRows.rows).toEqual([{ id: entityX, tax_code: ENTITY_X_CODE }]);
      await rlsClient.query('ROLLBACK');
    } finally {
      await rlsClient.end();
    }

    // Uploading directly into an entity outside the member's scope is refused.
    for (const forbiddenEntity of [defaultEntity, entityY]) {
      await expect(ingest(scopedMember, invoiceXml('8100'), forbiddenEntity)).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED', status: 403 });
    }

    // Scoped member uploads (omitting legalEntityId -> defaults to entity X via uploaderEntity) an invoice whose seller
    // is the default entity's tax code and buyer is a stranger.
    const defaultSellerProposal = await uploadAndExtract(scopedMember, invoiceXml('8101', { sellerTaxCode: DEFAULT_ENTITY_CODE, buyerTaxCode: STRANGER_CODE }));
    // Same check for a branch of the default entity and for another entity Y (passing entityX explicitly).
    const defaultBranchProposal = await uploadAndExtract(scopedMember, invoiceXml('8102', { sellerTaxCode: `${DEFAULT_ENTITY_CODE}-001`, buyerTaxCode: STRANGER_CODE }), entityX);
    const otherEntityProposal = await uploadAndExtract(scopedMember, invoiceXml('8103', { sellerTaxCode: ENTITY_Y_CODE, buyerTaxCode: STRANGER_CODE }));

    // An owner-uploaded proposal in the default entity stays hidden from the scoped member under proposal le_scope RLS.
    const defaultEntityProposal = await uploadAndExtract(owner, invoiceXml('8104', { sellerTaxCode: DEFAULT_ENTITY_CODE, buyerTaxCode: STRANGER_CODE }), defaultEntity);
    const scopedInbox = await rpc<InboxItem[]>('inbox/list', scopedMember, { status: 'pending' });
    expect(scopedInbox.status).toBe(200);
    expect(scopedInbox.body.map((p) => p.id)).toEqual(expect.arrayContaining([defaultSellerProposal, defaultBranchProposal, otherEntityProposal]));
    expect(scopedInbox.body.map((p) => p.id)).not.toContain(defaultEntityProposal);
    expect((await rpc('inbox/get', scopedMember, { id: defaultEntityProposal })).status).toBe(404);

    for (const proposalId of [defaultSellerProposal, defaultBranchProposal, otherEntityProposal]) {
      const detail = await rpc<InboxDetail>('inbox/get', scopedMember, { id: proposalId });
      expect(detail.status).toBe(200);
      expect(detail.body).toMatchObject({
        direction: 'sale',
        legalEntityId: entityX,
        canApprove: false,
        approveReason: 'not_eligible',
      });
      // Scoped members hold no org-wide approval rights.
      expect(await approveRpc(scopedMember, proposalId)).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
      // Approving in X is refused with SALE_OTHER_ENTITY (both single and bulk approval).
      expect(await approveRpc(owner, proposalId)).toMatchObject({ status: 422, body: { code: 'SALE_OTHER_ENTITY' } });
    }

    const bulk = await approveManyRpc(owner, [defaultSellerProposal, defaultBranchProposal, otherEntityProposal]);
    expect(bulk.status).toBe(200);
    expect(bulk.body.results).toEqual([
      expect.objectContaining({ id: defaultSellerProposal, outcome: 'refused', code: 'SALE_OTHER_ENTITY' }),
      expect.objectContaining({ id: defaultBranchProposal, outcome: 'refused', code: 'SALE_OTHER_ENTITY' }),
      expect.objectContaining({ id: otherEntityProposal, outcome: 'refused', code: 'SALE_OTHER_ENTITY' }),
    ]);

    // Never booked as a sale (or a purchase) in entity X.
    const bookedInX = await admin(async (c) => ({
      documents: Number((await c.query<{ n: string }>('SELECT count(*) AS n FROM ludy_finance.purchase_document WHERE org_id = $1 AND legal_entity_id = $2', [org.orgId, entityX])).rows[0]?.n),
      entries: Number((await c.query<{ n: string }>('SELECT count(*) AS n FROM ludy_finance.journal_entry WHERE org_id = $1 AND legal_entity_id = $2', [org.orgId, entityX])).rows[0]?.n),
    }));
    expect(bookedInX).toEqual({ documents: 0, entries: 0 });

    // Clean up pending proposals so the inbox stays clear for later tests.
    for (const id of [defaultSellerProposal, defaultBranchProposal, otherEntityProposal]) {
      expect((await rpc('inbox/reject', scopedMember, { id, reason: 'Sai pháp nhân' })).status).toBe(200);
    }
    expect((await rpc('inbox/reject', owner, { id: defaultEntityProposal, reason: 'Dọn hộp thư' })).status).toBe(200);
  });

  it('reads and approves invoices from the default or another entity as purchases in X when X is the buyer', async () => {
    const fromDefault = await uploadAndExtract(scopedMember, invoiceXml('8201', { sellerTaxCode: DEFAULT_ENTITY_CODE, buyerTaxCode: ENTITY_X_CODE }));
    const fromOther = await uploadAndExtract(scopedMember, invoiceXml('8202', { sellerTaxCode: ENTITY_Y_CODE, buyerTaxCode: ENTITY_X_CODE }), entityX);

    for (const proposalId of [fromDefault, fromOther]) {
      const detail = await rpc<InboxDetail>('inbox/get', scopedMember, { id: proposalId });
      expect(detail.status).toBe(200);
      expect(detail.body).toMatchObject({ direction: 'purchase', legalEntityId: entityX });
      expect(detail.body.payload.direction).toBeUndefined();
      expect(detail.body.payload.checks.map((c) => c.id)).not.toContain('buyer_tax_code');
    }

    const approvedDefault = await approveRpc(owner, fromDefault);
    expect(approvedDefault.status).toBe(200);
    expect(approvedDefault.body).toMatchObject({ documentId: expect.any(String), journalEntryId: expect.any(String) });

    const approvedOther = await approveRpc(owner, fromOther);
    expect(approvedOther.status).toBe(200);
    expect(approvedOther.body).toMatchObject({ documentId: expect.any(String), journalEntryId: expect.any(String) });

    const storedDocs = await admin(
      async (c) =>
        (
          await c.query<{ id: string; direction: string; legal_entity_id: string; invoice_number: string }>(
            `SELECT id, direction, legal_entity_id, invoice_number
             FROM ludy_finance.purchase_document
             WHERE org_id = $1 AND legal_entity_id = $2
             ORDER BY invoice_number`,
            [org.orgId, entityX],
          )
        ).rows,
    );
    expect(storedDocs).toEqual([
      { id: approvedDefault.body.documentId, direction: 'purchase', legal_entity_id: entityX, invoice_number: '8201' },
      { id: approvedOther.body.documentId, direction: 'purchase', legal_entity_id: entityX, invoice_number: '8202' },
    ]);

    // The scoped member reads the booked purchases in X (both omitting legalEntityId and naming X), and is refused for other entities.
    const docsOmitted = await rpc<Array<{ id: string; direction: string; number: string }>>('documents/list', scopedMember, {});
    expect(docsOmitted.status).toBe(200);
    expect(docsOmitted.body).toHaveLength(2);
    expect(docsOmitted.body.map((d) => [d.number, d.direction])).toEqual(
      expect.arrayContaining([
        ['8201', 'purchase'],
        ['8202', 'purchase'],
      ]),
    );
    const docsExplicit = await rpc<Array<{ id: string; direction: string }>>('documents/list', scopedMember, { legalEntityId: entityX });
    expect(docsExplicit.status).toBe(200);
    expect(docsExplicit.body.map((d) => d.direction)).toEqual(['purchase', 'purchase']);

    const journal = await rpc<Array<{ id: string }>>('journal/list', scopedMember, { legalEntityId: entityX });
    expect(journal.status).toBe(200);
    expect(journal.body.map((e) => e.id).sort()).toEqual([approvedDefault.body.journalEntryId, approvedOther.body.journalEntryId].sort());

    const vat = await rpc<VatReport>('vat/period', scopedMember, { period: '2026-09', legalEntityId: entityX });
    expect(vat.status).toBe(200);
    expect(vat.body.output.documents).toEqual([]);
    expect(vat.body.input.documents.map((d) => d.id).sort()).toEqual([approvedDefault.body.documentId, approvedOther.body.documentId].sort());

    const vouchers = await runtime.query<PurchaseVoucher[]>('finance.vouchers.purchases', {}, { actor: asUser(scopedMember), orgId: org.orgId });
    expect(vouchers.map((v) => v.invoice.number).sort()).toEqual(['8201', '8202']);

    for (const forbiddenEntity of [defaultEntity, entityY]) {
      expect(await rpc('documents/list', scopedMember, { legalEntityId: forbiddenEntity })).toMatchObject({
        status: 403,
        body: { code: 'LEGAL_ENTITY_NOT_ALLOWED' },
      });
      expect(await rpc('vat/period', scopedMember, { period: '2026-09', legalEntityId: forbiddenEntity })).toMatchObject({
        status: 403,
        body: { code: 'LEGAL_ENTITY_NOT_ALLOWED' },
      });
    }
  });

  it('refuses a stale purchase proposal with OWN_INVOICE after a new legal entity is created carrying that seller tax code', async () => {
    // Extracted before any entity carries LATE_ENTITY_CODE: readSeller classifies it as a purchase in X.
    const staleInX = await uploadAndExtract(scopedMember, invoiceXml('8301', { sellerTaxCode: LATE_ENTITY_CODE, buyerTaxCode: STRANGER_CODE }));
    expect((await rpc<InboxDetail>('inbox/get', scopedMember, { id: staleInX })).body).toMatchObject({
      direction: 'purchase',
      status: 'pending',
      legalEntityId: entityX,
    });

    // Also verify a stale purchase proposal in the default entity before creating a new entity with LATE_DEFAULT_CODE.
    const staleInDefault = await uploadAndExtract(owner, invoiceXml('8302', { sellerTaxCode: LATE_DEFAULT_CODE, buyerTaxCode: STRANGER_CODE }), defaultEntity);
    expect((await rpc<InboxDetail>('inbox/get', owner, { id: staleInDefault })).body).toMatchObject({
      direction: 'purchase',
      status: 'pending',
      legalEntityId: defaultEntity,
    });

    const createdLate = await rpc<{ id: string; taxCode: string | null }>('legalEntities/create', owner, {
      name: 'Pháp nhân mới Z',
      kind: 'company',
      taxCode: LATE_ENTITY_CODE,
      parentId: null,
    });
    expect(createdLate).toMatchObject({ status: 200, body: { taxCode: LATE_ENTITY_CODE } });

    const createdLateDefault = await rpc<{ id: string; taxCode: string | null }>('legalEntities/create', owner, {
      name: 'Pháp nhân mới W',
      kind: 'company',
      taxCode: LATE_DEFAULT_CODE,
      parentId: null,
    });
    expect(createdLateDefault).toMatchObject({ status: 200, body: { taxCode: LATE_DEFAULT_CODE } });

    // Approving either stale purchase proposal is now refused with OWN_INVOICE (single and bulk).
    expect(await approveRpc(owner, staleInX)).toMatchObject({ status: 422, body: { code: 'OWN_INVOICE' } });
    expect(await approveRpc(adminUser, staleInDefault)).toMatchObject({ status: 422, body: { code: 'OWN_INVOICE' } });

    const bulk = await approveManyRpc(adminUser, [staleInX, staleInDefault]);
    expect(bulk.status).toBe(200);
    expect(bulk.body.results).toEqual([
      expect.objectContaining({ id: staleInX, outcome: 'refused', code: 'OWN_INVOICE' }),
      expect.objectContaining({ id: staleInDefault, outcome: 'refused', code: 'OWN_INVOICE' }),
    ]);

    const staleRows = await admin(
      async (c) =>
        (
          await c.query<{ id: string; status: string }>(
            'SELECT id, status FROM ludy_kernel.proposal WHERE org_id = $1 AND id = ANY($2::uuid[]) ORDER BY id',
            [org.orgId, [staleInX, staleInDefault]],
          )
        ).rows,
    );
    expect(staleRows).toHaveLength(2);
    expect(staleRows.every((r) => r.status === 'pending')).toBe(true);

    const staleDocs = await admin(
      async (c) =>
        (
          await c.query<{ n: string }>(
            `SELECT count(*) AS n FROM ludy_finance.purchase_document WHERE org_id = $1 AND invoice_number IN ('8301', '8302')`,
            [org.orgId],
          )
        ).rows[0]?.n,
    );
    expect(Number(staleDocs)).toBe(0);
  });
});
