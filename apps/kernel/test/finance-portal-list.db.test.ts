// The tax portal's purchase-invoice list (#465), on a real PostgreSQL 17, through the HTTP API and the worker
// function: the upload with purpose import (stored, never read as a document), the import command, the read in the
// parsing sandbox, the reconciliation against booked, voided and pending purchases (missing, amount mismatch,
// cancelled, not on the portal), period scoping, removing and re-importing a list, the checks that refuse another
// company's or a sales list, roles, and the org boundary. The matching rules are unit-tested in
// modules/finance/test/portal-reconcile.test.ts and the reader in apps/extract/test/portal-list.test.ts.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import type { ExtractClient } from '@ludy/extract-contract';
import type { ParsedInvoice } from '@ludy/l10n-vn';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import { Runtime, fileKey, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { extractAndPropose, financeCommands, financeQueries, importPortalList } from '@ludy/mod-finance';
import { PORTAL_HEADER, buildXlsx, portalListXlsx, portalRow, type PortalInvoiceSpec } from '../../extract/test/xlsx-fixture.ts';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { inProcessExtract } from './extract-service.ts';
import { TEST_MANIFESTS } from './manifests.ts';
import { contextToken } from './context-token.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const FIXTURE = readFileSync(new URL('../../extract/test/fixtures/einvoice-basic.xml', import.meta.url), 'utf8');
const PARSED = JSON.parse(readFileSync(new URL('../../../packages/l10n-vn/test/fixtures/einvoice-basic.parsed.json', import.meta.url), 'utf8')) as ParsedInvoice;
const SECRET = 'test-only-jwt-secret-for-portal-list-0123456789';
const ISSUER = 'ludy-auth';
// The fixture's seller and buyer.
const SELLER = '0101234564';
const BUYER = '0309876546';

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

const suite = ADMIN ? describe : describe.skip;

suite('tax portal purchase list (#465)', () => {
  const dbName = `ludy_test_portal_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let runtime: Runtime;
  let workerRuntime: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();
  let extract: ExtractClient;
  const owner: Account = { subject: randomUUID(), email: 'owner@portal.test', session: randomUUID(), userId: '' };
  const viewer: Account = { subject: randomUUID(), email: 'viewer@portal.test', session: randomUUID(), userId: '' };
  const outsider: Account = { subject: randomUUID(), email: 'outsider@portal.test', session: randomUUID(), userId: '' };
  let org = { slug: '', orgId: '' };
  let otherOrg = { slug: '', orgId: '' };

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: owner.session });
  const asMfa = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, sessionId: owner.session, mfaAt: Math.floor(Date.now() / 1000) });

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

  async function rpc(path: string, token: string, input: unknown, slug: string | null = org.slug) {
    const response = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(slug ? { 'x-ludy-org': slug } : {}) },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const body = (await response.json().catch(() => null)) as ({ json?: unknown } & Record<string, unknown>) | null;
    return { status: response.status, body: (body && 'json' in body ? body.json : body) as any };
  }

  async function upload(token: string, name: string, bytes: Uint8Array, purpose = 'import', slug = org.slug) {
    const form = new FormData();
    form.append('file', new File([Buffer.from(bytes)], name));
    form.append('purpose', purpose);
    const response = await app.request('/api/files', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'x-ludy-org': slug }, body: form });
    return { status: response.status, body: (await response.json()) as any };
  }

  // The fixture invoice (1,800,000 + VAT 180,000 = 1,980,000) under another number and date.
  const invoice = (number: string, date: string) =>
    new TextEncoder().encode(FIXTURE.replace('<SHDon>1234</SHDon>', `<SHDon>${number}</SHDon>`).replace('<NLap>2026-09-15</NLap>', `<NLap>${date}</NLap>`));

  // Uploads and reads one invoice; approves it unless it should stay in the Inbox.
  async function receive(number: string, date: string, approve = true) {
    const bytes = invoice(number, date);
    const sha256 = sha256Hex(bytes);
    const storageKey = fileKey(org.orgId, sha256);
    const generation = await store.put(storageKey, bytes);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      { filename: 'hd.xml', contentType: 'application/xml', sizeBytes: bytes.byteLength, sha256, storageKey, generation, source: 'upload' },
      { actor: asUser(owner.userId), orgId: org.orgId },
    );
    const { proposalId } = await extractAndPropose({ runtime: workerRuntime, store, extractor: null, extract, today: () => '2026-10-17' }, org.orgId, fileId);
    if (!approve) return { proposalId, documentId: null, journalEntryId: null };
    const done = await runtime.execute<{ documentId: string; journalEntryId: string }>(
      'kernel.proposal.approve',
      { acceptUnverifiedSignature: true, id: proposalId, revision: 1 },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    return { proposalId, ...done };
  }

  const spec = (number: string, date: string, extra: Partial<PortalInvoiceSpec> = {}): PortalInvoiceSpec => ({
    template: 1,
    series: 'C26TAB',
    number,
    date,
    sellerTaxCode: SELLER,
    subtotal: 1_800_000,
    vat: 180_000,
    total: 1_980_000,
    ...extra,
  });

  // Uploads a list, imports it for the period and runs the worker step.
  async function importList(invoices: PortalInvoiceSpec[], period: string, direction?: 'purchase' | 'sale', legalEntityId?: string) {
    const bytes = portalListXlsx(invoices);
    const uploaded = await upload(await tokenFor(owner), `ds-${period}.xlsx`, bytes);
    expect(uploaded.status).toBe(200);
    const fileId = uploaded.body.files[0].fileId as string;
    const imported = await rpc('portalList/import', await tokenFor(owner), { period, fileId, ...(direction ? { direction } : {}), ...(legalEntityId ? { legalEntityId } : {}) });
    expect(imported.status, JSON.stringify(imported.body)).toBe(200);
    const listId = imported.body.listId as string;
    await importPortalList({ runtime: workerRuntime, store, extract }, org.orgId, listId);
    return { fileId, listId };
  }

  beforeAll(async () => {
    extract = inProcessExtract();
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

    for (const who of [owner, viewer, outsider]) {
      const me = await rpc('me/get', await tokenFor(who), undefined, null);
      expect(me.status).toBe(200);
      who.userId = String(me.body?.userId);
    }
    const created = await rpc('org/create', await tokenFor(owner), { name: 'Công ty Người Mua Mẫu', idempotencyKey: randomUUID() }, null);
    expect(created.status).toBe(200);
    org = { slug: String(created.body?.slug), orgId: String(created.body?.orgId) };
    expect((await rpc('org/setTaxCode', await tokenFor(owner), { taxCode: BUYER })).status).toBe(200);
    const invite = await rpc('org/invite', await tokenFor(owner, { mfa: true }), { email: viewer.email, role: 'viewer' });
    expect(invite.status).toBe(200);
    expect((await rpc('invites/accept', await tokenFor(viewer), { token: String(invite.body?.acceptPath).split('#')[1] }, null)).status).toBe(200);
    const other = await rpc('org/create', await tokenFor(outsider), { name: 'Công ty khác', idempotencyKey: randomUUID() }, null);
    otherOrg = { slug: String(other.body?.slug), orgId: String(other.body?.orgId) };

    // September: 9001 booked and on the portal; 9002 booked then voided (missing again); 9003 waiting in the Inbox;
    // 9004 booked with another total on the portal; 9005 booked but cancelled on the portal; 9006 booked and not on the
    // portal. October: 1001 booked (another period).
    await receive('9001', '2026-09-03');
    const voided = await receive('9002', '2026-09-05');
    await receive('9003', '2026-09-08', false);
    await receive('9004', '2026-09-10');
    await receive('9005', '2026-09-12');
    await receive('9006', '2026-09-14');
    await receive('1001', '2026-10-02');
    const asked = await rpc('inbox/request', await tokenFor(owner), {
      command: 'finance.journal.reverse',
      input: { entryId: voided.journalEntryId, entryDate: '2026-09-30', reason: 'Hóa đơn ghi nhầm' },
      idempotencyKey: randomUUID(),
    });
    expect(asked.status).toBe(200);
    const approved = await rpc('inbox/approve', await tokenFor(owner, { mfa: true }), { acceptUnverifiedSignature: true, id: asked.body.proposalId, revision: 1, idempotencyKey: randomUUID() });
    expect(approved.body).toMatchObject({ voidedDocumentId: voided.documentId });
  });

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('stores an import upload as a spreadsheet that never reaches the Inbox, and refuses anything but .xlsx', async () => {
    const token = await tokenFor(owner);
    const xml = await upload(token, 'hd.xml', invoice('7777', '2026-09-01'));
    expect(xml.status).toBe(415);
    expect(xml.body.message).toMatch(/chỉ nhận tệp Excel dạng \.xlsx/);
    const xlsx = await upload(token, 'danh-sach.xlsx', portalListXlsx([spec('1', '2026-09-01')]));
    expect(xlsx.status).toBe(200);
    const fileId = xlsx.body.files[0].fileId as string;
    const row = await admin(async (c) => (await c.query('SELECT source, content_type, filename FROM ludy_kernel.file WHERE id = $1', [fileId])).rows[0]);
    expect(row).toEqual({ source: 'import', content_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', filename: 'danh-sach.xlsx' });
    const outbox = await admin(async (c) => (await c.query(`SELECT count(*)::int AS n FROM ludy_kernel.outbox_event WHERE type = 'kernel.file.ingested' AND payload ->> 'fileId' = $1`, [fileId])).rows[0]);
    expect(outbox.n).toBe(0);
    const recent = await rpc('files/recent', token, undefined);
    expect(recent.body.map((f: { id: string }) => f.id)).not.toContain(fileId);
  });

  it('reconciles the period: missing, in the Inbox, amount mismatch, cancelled but booked, not on the portal', async () => {
    const { listId } = await importList(
      [
        spec('9001', '03/09/2026'),
        spec('9002', '05/09/2026'),
        spec('9003', '08/09/2026'),
        spec('9004', '10/09/2026', { total: 2_000_000 }),
        spec('9005', '12/09/2026', { status: 'Hóa đơn đã bị hủy' }),
        spec('9007', '20/09/2026', { sellerTaxCode: '0100109107', series: 'C26TXY' }),
        spec('9008', '21/09/2026', { status: 'Hóa đơn đã bị thay thế' }),
        // The same invoice twice (two overlapping exports).
        spec('9001', '03/09/2026'),
      ],
      '2026-09',
    );
    const result = await rpc('portalList/reconcile', await tokenFor(viewer), { period: '2026-09' });
    expect(result.status).toBe(200);
    expect(result.body.lists).toEqual([expect.objectContaining({ id: listId, status: 'done', rowCount: 8, listFrom: '2026-09-01', listTo: '2026-09-30', error: null })]);
    const byNumber = Object.fromEntries(
      result.body.items.map((i: any) => [i.portal?.number ?? i.ludy?.number, { outcome: i.outcome, kind: i.ludy?.kind ?? null, differences: i.differences, duplicateRows: i.duplicateRows }]),
    );
    expect(byNumber).toEqual({
      '9001': { outcome: 'matched', kind: 'document', differences: [], duplicateRows: 1 },
      '9002': { outcome: 'missing', kind: null, differences: [], duplicateRows: 0 },
      '9003': { outcome: 'in_inbox', kind: 'proposal', differences: [], duplicateRows: 0 },
      '9004': { outcome: 'amount_mismatch', kind: 'document', differences: ['total'], duplicateRows: 0 },
      '9005': { outcome: 'void_in_ludy', kind: 'document', differences: [], duplicateRows: 0 },
      '9006': { outcome: 'not_on_portal', kind: 'document', differences: [], duplicateRows: 0 },
      '9007': { outcome: 'missing', kind: null, differences: [], duplicateRows: 0 },
      '9008': { outcome: 'void', kind: null, differences: [], duplicateRows: 0 },
    });
    expect(result.body.summary).toMatchObject({ portalInvoices: 7, matched: 1, inInbox: 1, amountMismatch: 1, missing: 2, voidInLudy: 1, void: 1, notOnPortal: 1, duplicateRows: 1 });
    // The template came from the booked document's proposal.
    expect(result.body.items.find((i: any) => i.portal?.number === '9001').ludy).toMatchObject({ template: '1', series: 'C26TAB', sellerTaxCode: SELLER });
  });

  it('keeps lists and Crove-only invoices to their period', async () => {
    const october = await rpc('portalList/reconcile', await tokenFor(owner), { period: '2026-10' });
    expect(october.status).toBe(200);
    // No list for October: nothing is compared, so 1001 is not reported as missing from the portal.
    expect(october.body).toMatchObject({ lists: [], items: [], summary: { portalInvoices: 0, notOnPortal: 0 } });
    const quarter = await rpc('portalList/reconcile', await tokenFor(owner), { period: '2026-Q3' });
    expect(quarter.body.lists).toEqual([]);
    const september = await rpc('portalList/reconcile', await tokenFor(owner), { period: '2026-09' });
    expect(september.body.items.some((i: any) => i.ludy?.number === '1001')).toBe(false);
  });

  it('refuses the same file twice in a period, and takes a removed list out of the reconciliation', async () => {
    const before = await rpc('portalList/reconcile', await tokenFor(owner), { period: '2026-09' });
    const [list] = before.body.lists;
    const again = await rpc('portalList/import', await tokenFor(owner), { period: '2026-09', fileId: list.fileId });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('PORTAL_LIST_EXISTS');
    expect((await rpc('portalList/remove', await tokenFor(viewer), { listId: list.id })).status).toBe(403);
    expect((await rpc('portalList/remove', await tokenFor(owner), { listId: list.id })).status).toBe(200);
    expect((await rpc('portalList/remove', await tokenFor(owner), { listId: list.id })).status).toBe(404);
    const after = await rpc('portalList/reconcile', await tokenFor(owner), { period: '2026-09' });
    expect(after.body).toMatchObject({ lists: [], items: [] });
    // The same file may be imported again once its list is removed; the rows are read afresh.
    const reimported = await rpc('portalList/import', await tokenFor(owner), { period: '2026-09', fileId: list.fileId });
    expect(reimported.status).toBe(200);
    await importPortalList({ runtime: workerRuntime, store, extract }, org.orgId, reimported.body.listId);
    const restored = await rpc('portalList/reconcile', await tokenFor(owner), { period: '2026-09' });
    expect(restored.body.summary.missing).toBe(2);
    const removed = await admin(async (c) => (await c.query('SELECT removed_by FROM ludy_finance.portal_invoice_list WHERE id = $1', [list.id])).rows[0]);
    expect(removed.removed_by).toBe(owner.userId);
  });

  it("records a list as failed when it is another company's, the sales list, or not a portal list", async () => {
    // Another company's purchases: the buyer column names it.
    const foreign = buildXlsx([PORTAL_HEADER, portalRow(1, { ...spec('1', '01/08/2026'), buyerTaxCode: '0100109107' })], { strings: 'inline' });
    const sales = portalListXlsx([spec('2', '02/08/2026', { sellerTaxCode: BUYER })]);
    const unknown = buildXlsx([['Mã TK', 'Tên TK'], ['111', 'Tiền mặt']]);
    const outcomes: Array<{ status: string; error: string | null }> = [];
    for (const bytes of [foreign, sales, unknown]) {
      const uploaded = await upload(await tokenFor(owner), 'ds.xlsx', bytes);
      const imported = await rpc('portalList/import', await tokenFor(owner), { period: '2026-08', fileId: uploaded.body.files[0].fileId });
      await importPortalList({ runtime: workerRuntime, store, extract }, org.orgId, imported.body.listId);
    }
    const august = await rpc('portalList/reconcile', await tokenFor(owner), { period: '2026-08' });
    for (const l of august.body.lists) outcomes.push({ status: l.status, error: l.error });
    expect(outcomes).toEqual([
      { status: 'failed', error: expect.stringContaining('mã số thuế 0100109107, không phải của công ty này (0309876546)') },
      { status: 'failed', error: expect.stringContaining('danh sách hóa đơn bán ra') },
      { status: 'failed', error: expect.stringContaining('Không nhận ra bảng danh sách hóa đơn') },
    ]);
    expect(august.body.items).toEqual([]);
  });

  it('lets only editors import, and keeps every list and file inside its org', async () => {
    const before = await rpc('portalList/reconcile', await tokenFor(owner), { period: '2026-09' });
    const fileId = before.body.lists[0].fileId as string;
    expect((await rpc('portalList/import', await tokenFor(viewer), { period: '2026-11', fileId })).status).toBe(403);
    // Another org cannot import this org's file, nor see its lists.
    const foreign = await rpc('portalList/import', await tokenFor(outsider), { period: '2026-09', fileId }, otherOrg.slug);
    expect(foreign.status).toBe(404);
    const theirs = await rpc('portalList/reconcile', await tokenFor(outsider), { period: '2026-09' }, otherOrg.slug);
    expect(theirs.body).toMatchObject({ lists: [], items: [] });
    expect((await rpc('portalList/reconcile', await tokenFor(outsider), { period: '2026-09' })).status).toBe(403);
    expect((await rpc('portalList/remove', await tokenFor(outsider), { listId: before.body.lists[0].id }, otherOrg.slug)).status).toBe(404);
    // An org without a tax code cannot import: a list could not be told apart from another company's.
    const own = await upload(await tokenFor(outsider), 'ds.xlsx', portalListXlsx([spec('1', '01/09/2026')]), 'import', otherOrg.slug);
    expect(own.status).toBe(200);
    const noTaxCode = await rpc('portalList/import', await tokenFor(outsider), { period: '2026-09', fileId: own.body.files[0].fileId }, otherOrg.slug);
    expect(noTaxCode.status).toBe(409);
    expect(noTaxCode.body.code).toBe('TAX_CODE_REQUIRED');
    expect(noTaxCode.body.message).toBe('Hãy nhập mã số thuế của công ty trong Cài đặt trước khi nhập danh sách hóa đơn từ cổng thuế');
  });

  it('records the rows it could not read, so the period shows an incomplete comparison', async () => {
    const bytes = buildXlsx([PORTAL_HEADER, portalRow(1, spec('7001', '01/07/2026')), portalRow(2, spec('7002', '31/02/2026')), portalRow(3, { ...spec('7003', '02/07/2026'), sellerTaxCode: '12345' })], {
      strings: 'inline',
    });
    const uploaded = await upload(await tokenFor(owner), 'ds-07.xlsx', bytes);
    const imported = await rpc('portalList/import', await tokenFor(owner), { period: '2026-07', fileId: uploaded.body.files[0].fileId });
    await importPortalList({ runtime: workerRuntime, store, extract }, org.orgId, imported.body.listId);
    const july = await rpc('portalList/reconcile', await tokenFor(viewer), { period: '2026-07' });
    expect(july.body.lists).toEqual([
      expect.objectContaining({
        status: 'done',
        rowCount: 1,
        skippedCount: 2,
        skipped: [
          { rowNo: 3, reason: 'bad_date' },
          { rowNo: 4, reason: 'bad_tax_code' },
        ],
      }),
    ]);
    expect(july.body.summary.missing).toBe(1);
  });

  it('records a list once, and the database keeps an outcome and its rows from changing', async () => {
    const { lists } = (await rpc('portalList/reconcile', await tokenFor(owner), { period: '2026-09' })).body;
    const listId = lists[0].id as string;
    const again = await workerRuntime.execute<{ recorded: boolean }>(
      'finance.portal_list.record',
      { listId, status: 'failed', error: 'late' },
      { actor: { type: 'system', component: 'test' }, orgId: org.orgId },
    );
    expect(again.recorded).toBe(false);
    await admin(async (c) => {
      await expect(c.query(`UPDATE ludy_finance.portal_invoice_list SET status = 'failed', error = 'x' WHERE id = $1`, [listId])).rejects.toThrow(/already has its outcome/);
      await expect(c.query(`UPDATE ludy_finance.portal_invoice_list SET period = '2026-10' WHERE id = $1`, [listId])).rejects.toThrow(/only its outcome/);
      await expect(c.query(`DELETE FROM ludy_finance.portal_invoice_list WHERE id = $1`, [listId])).rejects.toThrow(/never deleted/);
      await expect(c.query(`UPDATE ludy_finance.portal_invoice_row SET total = 0 WHERE list_id = $1`, [listId])).rejects.toThrow();
      await expect(
        c.query(
          `INSERT INTO ludy_finance.portal_invoice_row (org_id, list_id, row_no, seller_tax_code, series, number, issue_date, status)
           VALUES ($1, $2, 999, $3, 'C26TAB', '1', '2026-09-01', 'original')`,
          [org.orgId, listId, SELLER],
        ),
      ).rejects.toThrow(/already has its outcome/);
    });
    const audits = await admin(async (c) => (await c.query(`SELECT command, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command LIKE 'finance.portal_list.%' AND outcome = 'ok' ORDER BY occurred_at`, [org.orgId])).rows);
    expect(audits.map((a) => a.command)).toEqual(expect.arrayContaining(['finance.portal_list.import', 'finance.portal_list.record', 'finance.portal_list.remove']));
  });

  // Uploads a list and imports it for the period without running the worker: the list stays pending.
  async function pendingList(invoices: PortalInvoiceSpec[], period: string) {
    const uploaded = await upload(await tokenFor(owner), `ds-${period}.xlsx`, portalListXlsx(invoices));
    expect(uploaded.status, JSON.stringify(uploaded.body)).toBe(200);
    const imported = await rpc('portalList/import', await tokenFor(owner), { period, fileId: uploaded.body.files[0].fileId });
    expect(imported.status, JSON.stringify(imported.body)).toBe(200);
    return imported.body.listId as string;
  }

  it('lets only the worker record a list: in a member context the outcome and the rows are refused, removal is not (#506)', async () => {
    const listId = await pendingList([spec('5001', '01/06/2026')], '2026-06');
    const asMember = async (text: string, params: unknown[]) => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [org.orgId, contextToken(owner.userId, org.orgId)]);
        return await c.query(text, params);
      } finally {
        await c.query('ROLLBACK').catch(() => {});
        c.release();
      }
    };
    await expect(asMember(`UPDATE ludy_finance.portal_invoice_list SET status = 'failed', error = 'x', recorded_at = now() WHERE id = $1`, [listId])).rejects.toThrow(
      /only the worker that reads the list records its outcome/,
    );
    await expect(asMember('UPDATE ludy_finance.portal_invoice_list SET own_sales_count = 3 WHERE id = $1', [listId])).rejects.toThrow(/only the worker/);
    await expect(
      asMember(
        `INSERT INTO ludy_finance.portal_invoice_row (org_id, list_id, row_no, seller_tax_code, series, number, issue_date, status)
         VALUES ($1, $2, 1, $3, 'C26TAB', '1', '2026-06-01', 'original')`,
        [org.orgId, listId, SELLER],
      ),
    ).rejects.toThrow(/written only by the worker/);
    // A list never starts with an outcome, whoever inserts it.
    await expect(
      asMember(
        `INSERT INTO ludy_finance.portal_invoice_list (org_id, period, file_id, filename, list_from)
         SELECT org_id, '2026-05', file_id, 'x.xlsx', '2026-05-01' FROM ludy_finance.portal_invoice_list WHERE id = $1`,
        [listId],
      ),
    ).rejects.toThrow(/starts pending, without an outcome/);
    const removed = await asMember('UPDATE ludy_finance.portal_invoice_list SET removed_at = now(), removed_by = $2 WHERE id = $1 RETURNING id', [listId, owner.userId]);
    expect(removed.rowCount).toBe(1);
    // The worker still records it.
    await importPortalList({ runtime: workerRuntime, store, extract }, org.orgId, listId);
    const june = await rpc('portalList/reconcile', await tokenFor(owner), { period: '2026-06' });
    expect(june.body).toMatchObject({ lists: [expect.objectContaining({ id: listId, status: 'done', rowCount: 1 })], truncated: false });
  });

  it("counts the rows left out as the org's own sales or another buyer's, and shows them with the list (#506)", async () => {
    const bytes = buildXlsx(
      [
        PORTAL_HEADER,
        portalRow(1, spec('4001', '01/04/2026')),
        portalRow(2, spec('4002', '02/04/2026', { sellerTaxCode: BUYER })),
        portalRow(3, { ...spec('4003', '03/04/2026'), buyerTaxCode: '0100109107' }),
        portalRow(4, { ...spec('4004', '04/04/2026'), buyerTaxCode: '0100109107' }),
      ],
      { strings: 'inline' },
    );
    const uploaded = await upload(await tokenFor(owner), 'ds-04.xlsx', bytes);
    const imported = await rpc('portalList/import', await tokenFor(owner), { period: '2026-04', fileId: uploaded.body.files[0].fileId });
    await importPortalList({ runtime: workerRuntime, store, extract }, org.orgId, imported.body.listId);
    const april = await rpc('portalList/reconcile', await tokenFor(viewer), { period: '2026-04' });
    expect(april.body.lists).toEqual([expect.objectContaining({ status: 'done', rowCount: 1, ownSalesCount: 1, otherBuyerCount: 2, skippedCount: 0 })]);
  });

  it('refuses an impossible date from the sandbox with the reason, not a database error (#506)', async () => {
    const listId = await pendingList([spec('3001', '01/03/2026')], '2026-03');
    const answer = await extract.extract('portal_invoice_list', portalListXlsx([spec('3001', '01/03/2026')]));
    if (!answer.ok) throw new Error('fixture not read');
    const lying = {
      extract: async () => ({ ...answer, list: { ...answer.list, rows: answer.list.rows.map((r) => ({ ...r, issueDate: '2026-02-30' })) } }),
    } as unknown as ExtractClient;
    await importPortalList({ runtime: workerRuntime, store, extract: lying }, org.orgId, listId);
    const march = await rpc('portalList/reconcile', await tokenFor(owner), { period: '2026-03' });
    expect(march.body.lists).toEqual([expect.objectContaining({ id: listId, status: 'failed', error: expect.stringContaining('ngày lập hóa đơn không hợp lệ (2026-02-30)') })]);
    // The command checks the same on its own: an impossible date, a row number twice.
    const other = await pendingList([spec('3002', '02/03/2026')], '2026-03');
    const row = { rowNo: 1, sellerTaxCode: SELLER, sellerName: 'A', template: '1', series: 'C26TAB', number: '1', issueDate: '2026-02-30', currency: 'VND', subtotal: null, vatAmount: null, total: null, status: 'original', statusLabel: null, checkResult: null };
    const record = (rows: unknown[]) =>
      workerRuntime.execute(
        'finance.portal_list.record',
        { listId: other, status: 'done', listFrom: null, listTo: null, buyerTaxCode: null, rows, skippedCount: 0, skipped: [], ownSalesCount: 0, otherBuyerCount: 0 },
        { actor: { type: 'system', component: 'test' }, orgId: org.orgId },
      );
    await expect(record([row])).rejects.toMatchObject({ code: 'VALIDATION' });
    const good = { ...row, issueDate: '2026-03-01' };
    await expect(record([good, good])).rejects.toMatchObject({ code: 'VALIDATION' });
  });

  it('refuses a row dated year 0000, which PostgreSQL rejects, with the reason (#555)', async () => {
    const listId = await pendingList([spec('3101', '01/03/2026')], '2026-03');
    const answer = await extract.extract('portal_invoice_list', portalListXlsx([spec('3101', '01/03/2026')]));
    if (!answer.ok) throw new Error('fixture not read');
    const lying = {
      extract: async () => ({ ...answer, list: { ...answer.list, rows: answer.list.rows.map((r) => ({ ...r, issueDate: '0000-01-01' })) } }),
    } as unknown as ExtractClient;
    await importPortalList({ runtime: workerRuntime, store, extract: lying }, org.orgId, listId);
    const march = await rpc('portalList/reconcile', await tokenFor(owner), { period: '2026-03' });
    expect(march.body.lists).toContainEqual(expect.objectContaining({ id: listId, status: 'failed', error: expect.stringContaining('ngày lập hóa đơn không hợp lệ (0000-01-01)') }));
  });

  it('keeps an import upload and a document apart: neither is taken for the other (#506)', async () => {
    const workbook = portalListXlsx([spec('2001', '01/02/2026')]);
    const imported = await upload(await tokenFor(owner), 'ds-02.xlsx', workbook);
    expect(imported.status).toBe(200);
    // The same bytes as a document: refused with the reason, and nothing is sent to extraction.
    const asDocument = await upload(await tokenFor(owner), 'ds-02.xlsx', workbook, 'document');
    expect(asDocument.status).toBe(409);
    expect(asDocument.body.code).toBe('FILE_IS_IMPORT');
    const outbox = await admin(
      async (c) => (await c.query(`SELECT count(*)::int AS n FROM ludy_kernel.outbox_event WHERE type = 'kernel.file.ingested' AND payload ->> 'fileId' = $1`, [imported.body.files[0].fileId])).rows[0],
    );
    expect(outbox.n).toBe(0);
    // A ZIP uploaded as a document is not imported as a list, by the upload or by the import command.
    const zip = portalListXlsx([spec('2002', '02/02/2026')]);
    const document = await upload(await tokenFor(owner), 'chung-tu.zip', zip, 'document');
    expect(document.status, JSON.stringify(document.body)).toBe(200);
    const asImport = await upload(await tokenFor(owner), 'ds.xlsx', zip);
    expect(asImport.status).toBe(409);
    expect(asImport.body.code).toBe('FILE_IS_NOT_IMPORT');
    const command = await rpc('portalList/import', await tokenFor(owner), { period: '2026-02', fileId: document.body.files[0].fileId });
    expect(command.status).toBe(415);
    expect(command.body.code).toBe('UNSUPPORTED_TYPE');
  });

  it('records a list as failed when the period would hold more rows than the limit (#506)', async () => {
    const period = '2026-05';
    const lists = [
      await pendingList([spec('6001', '01/05/2026')], period),
      await pendingList([spec('6002', '02/05/2026')], period),
      await pendingList([spec('6003', '03/05/2026')], period),
    ];
    const rows = Array.from({ length: 20_000 }, (_, i) => ({
      rowNo: i + 1,
      sellerTaxCode: SELLER,
      sellerName: 'A',
      template: '1',
      series: 'C26TAB',
      number: String(i + 1),
      issueDate: '2026-05-01',
      currency: 'VND',
      subtotal: null,
      vatAmount: null,
      total: '1',
      status: 'original',
      statusLabel: null,
      checkResult: null,
    }));
    const record = (listId: string, n: number) =>
      workerRuntime.execute<{ recorded: boolean }>(
        'finance.portal_list.record',
        { listId, status: 'done', listFrom: null, listTo: null, buyerTaxCode: null, rows: rows.slice(0, n), skippedCount: 0, skipped: [], ownSalesCount: 0, otherBuyerCount: 0 },
        { actor: { type: 'system', component: 'test' }, orgId: org.orgId },
      );
    const [first, second, third] = lists as [string, string, string];
    await record(first, 20_000);
    await record(second, 20_000);
    await record(third, 10_001);
    const states = await admin(async (c) => (await c.query('SELECT id, status, error FROM ludy_finance.portal_invoice_list WHERE id = ANY($1::uuid[])', [lists])).rows);
    const byId = new Map(states.map((r) => [r.id as string, r]));
    expect([byId.get(first)?.status, byId.get(second)?.status]).toEqual(['done', 'done']);
    expect(byId.get(third)).toMatchObject({ status: 'failed', error: expect.stringContaining('đã có 40.000 hóa đơn từ các danh sách đã nhập, thêm 10.001 hóa đơn của danh sách này sẽ vượt mức 50.000 hóa đơn mỗi kỳ') });
  }, 60_000);

  // The sales list (#2141): the org is the seller, so the fixture's sides are swapped.
  const saleInvoice = (number: string, date: string) =>
    new TextEncoder().encode(
      FIXTURE.replace('<SHDon>1234</SHDon>', `<SHDon>${number}</SHDon>`)
        .replace('<NLap>2026-09-15</NLap>', `<NLap>${date}</NLap>`)
        .replace(`<MST>${SELLER}</MST>`, '<MST>__SELLER__</MST>')
        .replace(`<MST>${BUYER}</MST>`, `<MST>${SELLER}</MST>`)
        .replace('<MST>__SELLER__</MST>', `<MST>${BUYER}</MST>`),
    );

  async function receiveSale(number: string, date: string) {
    const bytes = saleInvoice(number, date);
    const sha256 = sha256Hex(bytes);
    const storageKey = fileKey(org.orgId, sha256);
    const generation = await store.put(storageKey, bytes);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      { filename: 'hd-ban.xml', contentType: 'application/xml', sizeBytes: bytes.byteLength, sha256, storageKey, generation, source: 'upload' },
      { actor: asUser(owner.userId), orgId: org.orgId },
    );
    const { proposalId } = await extractAndPropose({ runtime: workerRuntime, store, extractor: null, extract, today: () => '2026-10-17' }, org.orgId, fileId);
    return runtime.execute<{ documentId: string }>(
      'kernel.proposal.approve',
      { acceptUnverifiedSignature: true, id: proposalId, revision: 1 },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
  }

  // A sale on the portal's sales list: the org (BUYER here) is the seller and the fixture's seller the customer.
  const saleSpec = (number: string, date: string, extra: Partial<PortalInvoiceSpec> = {}): PortalInvoiceSpec =>
    spec(number, date, { sellerTaxCode: BUYER, buyerTaxCode: SELLER, ...extra });

  it('flags a sale the tax portal has that the books lack, or that is booked with another VAT (#2141)', async () => {
    // 8001 booked and on the portal; 8002 booked, the portal says VAT 200,000; 8003 only on the portal; 8004 booked,
    // not on the portal; 8005 cancelled on the portal and booked.
    await receiveSale('8001', '2026-09-03');
    await receiveSale('8002', '2026-09-05');
    await receiveSale('8004', '2026-09-09');
    await receiveSale('8005', '2026-09-11');
    const portalSales = [
      saleSpec('8001', '03/09/2026'),
      saleSpec('8002', '05/09/2026', { vat: 200_000 }),
      saleSpec('8003', '07/09/2026'),
      saleSpec('8005', '11/09/2026', { status: 'Hóa đơn đã bị hủy' }),
    ];
    const first = await importList(portalSales, '2026-09', 'sale');
    const result = await rpc('portalList/reconcile', await tokenFor(viewer), { period: '2026-09', direction: 'sale' });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body.direction).toBe('sale');
    expect(result.body.lists).toEqual([expect.objectContaining({ id: first.listId, direction: 'sale', status: 'done', rowCount: 4, error: null })]);
    const byNumber = Object.fromEntries(result.body.items.map((i: any) => [i.portal?.number ?? i.ludy?.number, { outcome: i.outcome, differences: i.differences }]));
    expect(byNumber).toEqual({
      '8001': { outcome: 'matched', differences: [] },
      '8002': { outcome: 'amount_mismatch', differences: ['vat'] },
      '8003': { outcome: 'missing', differences: [] },
      '8004': { outcome: 'not_on_portal', differences: [] },
      '8005': { outcome: 'void_in_ludy', differences: [] },
    });
    expect(result.body.summary).toMatchObject({ portalInvoices: 4, matched: 1, amountMismatch: 1, missing: 1, notOnPortal: 1, voidInLudy: 1 });
    // The customer is carried on both sides.
    expect(result.body.items.find((i: any) => i.portal?.number === '8003').portal).toMatchObject({ buyerTaxCode: SELLER, sellerTaxCode: BUYER });
    expect(result.body.items.find((i: any) => i.portal?.number === '8001').ludy).toMatchObject({ buyerTaxCode: SELLER, buyerName: expect.any(String) });
    // The purchase side of the period knows nothing of the sales list, and the books are untouched by the comparison.
    const purchases = await rpc('portalList/reconcile', await tokenFor(viewer), { period: '2026-09' });
    expect(purchases.body.direction).toBe('purchase');
    expect(purchases.body.lists.every((l: any) => l.direction === 'purchase')).toBe(true);
    expect(purchases.body.items.some((i: any) => ['8001', '8002', '8003', '8004', '8005'].includes(i.portal?.number ?? i.ludy?.number))).toBe(false);
    const sales = await admin(async (c) => (await c.query(`SELECT count(*)::int AS n FROM ludy_finance.purchase_document WHERE org_id = $1 AND direction = 'sale'`, [org.orgId])).rows[0]);
    expect(sales.n).toBe(4);

    // The same file is refused again; the same list exported again (other bytes) flags nothing new.
    const again = await rpc('portalList/import', await tokenFor(owner), { period: '2026-09', fileId: first.fileId, direction: 'sale' });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('PORTAL_LIST_EXISTS');
    await importList([...portalSales].reverse(), '2026-09', 'sale');
    const twice = await rpc('portalList/reconcile', await tokenFor(viewer), { period: '2026-09', direction: 'sale' });
    expect(twice.body.lists).toHaveLength(2);
    expect(twice.body.summary).toMatchObject({ portalInvoices: 4, matched: 1, amountMismatch: 1, missing: 1, notOnPortal: 1, voidInLudy: 1, duplicateRows: 4 });
  }, 60_000);

  it('refuses a purchase list imported as a sales list and the other way round (#2141)', async () => {
    const asSale = await importList([spec('8101', '03/09/2026')], '2025-08', 'sale');
    const august = await rpc('portalList/reconcile', await tokenFor(owner), { period: '2025-08', direction: 'sale' });
    expect(august.body.lists).toEqual([expect.objectContaining({ id: asSale.listId, status: 'failed', error: expect.stringContaining('Đây là danh sách hóa đơn mua vào') })]);
    const asPurchase = await importList([saleSpec('8102', '03/09/2026')], '2025-07', 'purchase');
    const july = await rpc('portalList/reconcile', await tokenFor(owner), { period: '2025-07' });
    expect(july.body.lists).toEqual([expect.objectContaining({ id: asPurchase.listId, status: 'failed', error: expect.stringContaining('Đây là danh sách hóa đơn bán ra') })]);
    // Another company's sales list is refused with its tax code.
    const foreign = await importList([saleSpec('8103', '03/09/2026', { sellerTaxCode: '0100109107' })], '2025-06', 'sale');
    const june = await rpc('portalList/reconcile', await tokenFor(owner), { period: '2025-06', direction: 'sale' });
    expect(june.body.lists).toEqual([expect.objectContaining({ id: foreign.listId, status: 'failed', error: expect.stringContaining('0100109107') })]);
  }, 60_000);

  it('stores and returns buyer_name on a missing sale without a buyer tax code, and leaves it null on purchases (#2151)', async () => {
    const { listId: saleListId } = await importList(
      [
        saleSpec('8201', '05/09/2025', { buyerTaxCode: null, buyerName: '  Nguyễn   Văn An  ' }),
        saleSpec('8202', '06/09/2025', { buyerTaxCode: SELLER, buyerName: 'CÔNG TY TNHH DỊCH VỤ MẪU' }),
        saleSpec('8203', '07/09/2025', { buyerTaxCode: SELLER, buyerName: '   ' }),
      ],
      '2025-09',
      'sale',
    );
    const storedSaleRows = await admin(async (c) =>
      (await c.query<{ number: string; buyer_tax_code: string | null; buyer_name: string | null }>(
        'SELECT number, buyer_tax_code, buyer_name FROM ludy_finance.portal_invoice_row WHERE list_id = $1 ORDER BY row_no',
        [saleListId],
      )).rows,
    );
    expect(storedSaleRows).toEqual([
      { number: '8201', buyer_tax_code: null, buyer_name: 'Nguyễn Văn An' },
      { number: '8202', buyer_tax_code: SELLER, buyer_name: 'CÔNG TY TNHH DỊCH VỤ MẪU' },
      { number: '8203', buyer_tax_code: SELLER, buyer_name: null },
    ]);

    const result = await rpc('portalList/reconcile', await tokenFor(viewer), { period: '2025-09', direction: 'sale' });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const byNumber = new Map<string, any>(result.body.items.map((i: any) => [i.portal?.number, i]));
    expect(byNumber.get('8201')).toMatchObject({ outcome: 'missing', portal: { buyerTaxCode: null, buyerName: 'Nguyễn Văn An' } });
    expect(byNumber.get('8202')).toMatchObject({ outcome: 'missing', portal: { buyerTaxCode: SELLER, buyerName: 'CÔNG TY TNHH DỊCH VỤ MẪU' } });
    expect(byNumber.get('8203')).toMatchObject({ outcome: 'missing', portal: { buyerTaxCode: SELLER, buyerName: null } });

    const { listId: purchaseListId } = await importList([spec('8204', '08/09/2025', { buyerName: 'Công ty Người Mua Mẫu' })], '2025-09', 'purchase');
    const storedPurchaseRows = await admin(async (c) =>
      (await c.query<{ buyer_tax_code: string | null; buyer_name: string | null }>(
        'SELECT buyer_tax_code, buyer_name FROM ludy_finance.portal_invoice_row WHERE list_id = $1',
        [purchaseListId],
      )).rows,
    );
    expect(storedPurchaseRows).toEqual([{ buyer_tax_code: null, buyer_name: null }]);
  }, 60_000);

  it("verifies portal list ownership against each legal entity's own tax code (#2158)", async () => {
    const token = await tokenFor(owner);
    const listed = await rpc('legalEntities/list', token, undefined);
    expect(listed.status).toBe(200);
    const defaultEntity = (listed.body as Array<{ id: string; isDefault: boolean }>).find((e) => e.isDefault)?.id as string;

    const branchCode = `${BUYER}-001`;
    const subCode = '0109998887';
    const branchRes = await rpc('legalEntities/create', token, { name: 'Chi nhánh 1', kind: 'branch', taxCode: branchCode, parentId: defaultEntity });
    expect(branchRes.status, JSON.stringify(branchRes.body)).toBe(200);
    const branchId = branchRes.body.id as string;

    const subRes = await rpc('legalEntities/create', token, { name: 'Công ty con', kind: 'company', taxCode: subCode, parentId: null });
    expect(subRes.status, JSON.stringify(subRes.body)).toBe(200);
    const subId = subRes.body.id as string;

    const bareRes = await rpc('legalEntities/create', token, { name: 'Chi nhánh chưa có MST', kind: 'branch', taxCode: null, parentId: defaultEntity });
    expect(bareRes.status, JSON.stringify(bareRes.body)).toBe(200);
    const bareId = bareRes.body.id as string;

    // 1. Branch (13-digit sub-tax-code) accepts its own sales and purchase lists, and refuses the default entity's and a sibling branch's.
    const branchSaleOk = await importList([saleSpec('9301', '10/01/2025', { sellerTaxCode: branchCode })], '2025-01', 'sale', branchId);
    const branchSaleDefault = await importList([saleSpec('9302', '10/01/2025', { sellerTaxCode: BUYER })], '2025-01', 'sale', branchId);
    const branchSaleSibling = await importList([saleSpec('9303', '10/01/2025', { sellerTaxCode: `${BUYER}-002` })], '2025-01', 'sale', branchId);
    const branchSales = await rpc('portalList/reconcile', token, { period: '2025-01', direction: 'sale', legalEntityId: branchId });
    expect(branchSales.status).toBe(200);
    expect(branchSales.body.lists).toEqual([
      expect.objectContaining({ id: branchSaleOk.listId, status: 'done', rowCount: 1 }),
      expect.objectContaining({ id: branchSaleDefault.listId, status: 'failed', error: expect.stringContaining(`${BUYER}, không phải của công ty này (${branchCode})`) }),
      expect.objectContaining({ id: branchSaleSibling.listId, status: 'failed', error: expect.stringContaining(`${BUYER}-002, không phải của công ty này (${branchCode})`) }),
    ]);

    const branchPurchaseOk = await importList([spec('9304', '11/01/2025', { buyerTaxCode: branchCode })], '2025-01', 'purchase', branchId);
    const branchPurchaseDefault = await importList([spec('9305', '11/01/2025', { buyerTaxCode: BUYER })], '2025-01', 'purchase', branchId);
    const branchPurchases = await rpc('portalList/reconcile', token, { period: '2025-01', direction: 'purchase', legalEntityId: branchId });
    expect(branchPurchases.status).toBe(200);
    expect(branchPurchases.body.lists).toEqual([
      expect.objectContaining({ id: branchPurchaseOk.listId, status: 'done', rowCount: 1 }),
      expect.objectContaining({ id: branchPurchaseDefault.listId, status: 'failed', error: expect.stringContaining(`${BUYER}, không phải của công ty này (${branchCode})`) }),
    ]);

    // 2. Distinct entity (10-digit tax code) vs default entity: each accepts its own sales/purchase list and rejects the other's.
    const subSaleOk = await importList([saleSpec('9401', '10/02/2025', { sellerTaxCode: subCode })], '2025-02', 'sale', subId);
    const subSaleDefault = await importList([saleSpec('9402', '10/02/2025', { sellerTaxCode: BUYER })], '2025-02', 'sale', subId);
    const subSales = await rpc('portalList/reconcile', token, { period: '2025-02', direction: 'sale', legalEntityId: subId });
    expect(subSales.body.lists).toEqual([
      expect.objectContaining({ id: subSaleOk.listId, status: 'done', rowCount: 1 }),
      expect.objectContaining({ id: subSaleDefault.listId, status: 'failed', error: expect.stringContaining(`${BUYER}, không phải của công ty này (${subCode})`) }),
    ]);

    const subPurchaseOk = await importList([spec('9403', '11/02/2025', { buyerTaxCode: subCode })], '2025-02', 'purchase', subId);
    const subPurchaseDefault = await importList([spec('9404', '11/02/2025', { buyerTaxCode: BUYER })], '2025-02', 'purchase', subId);
    const subPurchases = await rpc('portalList/reconcile', token, { period: '2025-02', direction: 'purchase', legalEntityId: subId });
    expect(subPurchases.body.lists).toEqual([
      expect.objectContaining({ id: subPurchaseOk.listId, status: 'done', rowCount: 1 }),
      expect.objectContaining({ id: subPurchaseDefault.listId, status: 'failed', error: expect.stringContaining(`${BUYER}, không phải của công ty này (${subCode})`) }),
    ]);

    const defaultSaleSub = await importList([saleSpec('9405', '12/02/2025', { sellerTaxCode: subCode })], '2025-02', 'sale', defaultEntity);
    const defaultSales = await rpc('portalList/reconcile', token, { period: '2025-02', direction: 'sale', legalEntityId: defaultEntity });
    expect(defaultSales.body.lists).toEqual([
      expect.objectContaining({ id: defaultSaleSub.listId, status: 'failed', error: expect.stringContaining(`${subCode}, không phải của công ty này (${BUYER})`) }),
    ]);

    const defaultPurchaseSub = await importList([spec('9406', '12/02/2025', { buyerTaxCode: subCode })], '2025-02', 'purchase', defaultEntity);
    const defaultPurchases = await rpc('portalList/reconcile', token, { period: '2025-02', direction: 'purchase', legalEntityId: defaultEntity });
    expect(defaultPurchases.body.lists).toEqual([
      expect.objectContaining({ id: defaultPurchaseSub.listId, status: 'failed', error: expect.stringContaining(`${subCode}, không phải của công ty này (${BUYER})`) }),
    ]);

    // 3. Bare entity (tax_code null): refused at import with a legal-entity-aware TAX_CODE_REQUIRED message and never falls back to tenant.tax_code in the worker.
    const bareUpload = await upload(token, 'ds-bare.xlsx', portalListXlsx([saleSpec('9501', '10/03/2025')]));
    expect(bareUpload.status).toBe(200);
    const bareImport = await rpc('portalList/import', token, { period: '2025-03', fileId: bareUpload.body.files[0].fileId, direction: 'sale', legalEntityId: bareId });
    expect(bareImport.status).toBe(409);
    expect(bareImport.body.code).toBe('TAX_CODE_REQUIRED');
    expect(bareImport.body.message).toBe('Hãy nhập mã số thuế của pháp nhân "Chi nhánh chưa có MST" trong Cài đặt trước khi nhập danh sách hóa đơn từ cổng thuế');
    const barePurchaseImport = await rpc('portalList/import', token, { period: '2025-03', fileId: bareUpload.body.files[0].fileId, direction: 'purchase', legalEntityId: bareId });
    expect(barePurchaseImport.status).toBe(409);
    expect(barePurchaseImport.body.code).toBe('TAX_CODE_REQUIRED');
    expect(barePurchaseImport.body.message).toBe('Hãy nhập mã số thuế của pháp nhân "Chi nhánh chưa có MST" trong Cài đặt trước khi nhập danh sách hóa đơn từ cổng thuế');

    const barePendingId = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_finance.portal_invoice_list (org_id, period, direction, legal_entity_id, file_id, filename, created_by)
             VALUES ($1, '2025-03', 'sale', $2, $3, 'ds-bare.xlsx', $4) RETURNING id`,
            [org.orgId, bareId, bareUpload.body.files[0].fileId, owner.userId],
          )
        ).rows[0]?.id as string,
    );
    await importPortalList({ runtime: workerRuntime, store, extract }, org.orgId, barePendingId);
    const bareReconcile = await rpc('portalList/reconcile', token, { period: '2025-03', direction: 'sale', legalEntityId: bareId });
    expect(bareReconcile.body.lists).toEqual([
      expect.objectContaining({ id: barePendingId, status: 'failed', error: expect.stringContaining('mã số thuế của công ty trong Cài đặt') }),
    ]);

    // 4. An entity with its own tax code inside an org whose tenant.tax_code is null can still import and verify against its own code.
    const outsiderToken = await tokenFor(outsider);
    const otherBranch = await rpc('legalEntities/create', outsiderToken, { name: 'Chi nhánh có MST', kind: 'company', taxCode: '0108887776', parentId: null }, otherOrg.slug);
    expect(otherBranch.status, JSON.stringify(otherBranch.body)).toBe(200);
    const otherBranchId = otherBranch.body.id as string;
    const otherUpload = await upload(outsiderToken, 'ds-other-branch.xlsx', portalListXlsx([saleSpec('9601', '10/04/2025', { sellerTaxCode: '0108887776' })]), 'import', otherOrg.slug);
    expect(otherUpload.status).toBe(200);
    const otherImported = await rpc('portalList/import', outsiderToken, { period: '2025-04', fileId: otherUpload.body.files[0].fileId, direction: 'sale', legalEntityId: otherBranchId }, otherOrg.slug);
    expect(otherImported.status, JSON.stringify(otherImported.body)).toBe(200);
    await importPortalList({ runtime: workerRuntime, store, extract }, otherOrg.orgId, otherImported.body.listId);
    const otherReconcile = await rpc('portalList/reconcile', outsiderToken, { period: '2025-04', direction: 'sale', legalEntityId: otherBranchId }, otherOrg.slug);
    expect(otherReconcile.body.lists).toEqual([expect.objectContaining({ id: otherImported.body.listId, status: 'done', rowCount: 1 })]);
  }, 60_000);

  it('keeps blank VAT and blank total rows out of matched and exposes unvaluedCount (#2157)', async () => {
    const token = await tokenFor(owner);
    await receive('9701', '2025-10-10');
    await receiveSale('9703', '2025-10-12');

    const blankSpec = (number: string, date: string, extra: Partial<PortalInvoiceSpec> = {}): PortalInvoiceSpec => ({
      template: 1,
      series: 'C26TAB',
      number,
      date,
      sellerTaxCode: SELLER,
      ...extra,
    });
    const blankPurchase = blankSpec('9701', '10/10/2025');
    const blankMissing = blankSpec('9702', '11/10/2025');
    await importList([blankPurchase, blankMissing], '2025-10', 'purchase');
    const purchaseRes = await rpc('portalList/reconcile', token, { period: '2025-10', direction: 'purchase' });
    expect(purchaseRes.status, JSON.stringify(purchaseRes.body)).toBe(200);
    const byNumPurchase = Object.fromEntries(purchaseRes.body.items.map((i: any) => [i.portal?.number ?? i.ludy?.number, i.outcome]));
    expect(byNumPurchase).toEqual({
      '9701': 'unvalued',
      '9702': 'missing',
    });
    expect(purchaseRes.body.summary).toMatchObject({ portalInvoices: 2, matched: 0, unvaluedCount: 1, missing: 1 });

    const blankSale = blankSpec('9703', '12/10/2025', { sellerTaxCode: BUYER, buyerTaxCode: SELLER });
    await importList([blankSale], '2025-10', 'sale');
    const saleRes = await rpc('portalList/reconcile', token, { period: '2025-10', direction: 'sale' });
    expect(saleRes.status, JSON.stringify(saleRes.body)).toBe(200);
    expect(saleRes.body.items).toEqual([expect.objectContaining({ outcome: 'unvalued', portal: expect.objectContaining({ number: '9703', vatAmount: null, total: null }) })]);
    expect(saleRes.body.summary).toMatchObject({ portalInvoices: 1, matched: 0, unvaluedCount: 1 });
  }, 60_000);

  it('does not throw PERIOD_TOO_LARGE on an old outlier portal row spanning >20,000 unrelated docs, while enforcing the limit when in-period exceeds 20,000 (#2157)', async () => {
    const token = await tokenFor(owner);
    const spanTax = '0107776661';
    const bigTax = '0107776662';
    const spanEntityRes = await rpc('legalEntities/create', token, { name: 'Chi nhánh Span', kind: 'company', taxCode: spanTax, parentId: null });
    expect(spanEntityRes.status, JSON.stringify(spanEntityRes.body)).toBe(200);
    const spanEntityId = spanEntityRes.body.id as string;
    const bigEntityRes = await rpc('legalEntities/create', token, { name: 'Chi nhánh Over Limit', kind: 'company', taxCode: bigTax, parentId: null });
    expect(bigEntityRes.status, JSON.stringify(bigEntityRes.body)).toBe(200);
    const bigEntityId = bigEntityRes.body.id as string;

    await admin(async (c) => {
      const partyRow = await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.party WHERE org_id = $1 AND tax_code = $2 LIMIT 1`, [org.orgId, SELLER]);
      const partyId = partyRow.rows[0]?.id as string;
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      // 20,005 historical docs in 2021..2025 between an outlier row (2020-01-10) and the reconciled period (2026-01),
      // the matched 2020 outlier and 2026 in-period doc, and 20,001 in-period docs on a separate entity.
      await c.query(
        `CREATE TEMP TABLE bulk_portal_docs ON COMMIT DROP AS
         SELECT $1::uuid AS entity_id, 'C21OLD'::text AS series, 'OLD-' || i AS num,
                ('2021-01-01'::date + (i % 1500))::date AS dt, 100000::numeric AS sub, 10000::numeric AS vat, 110000::numeric AS tot,
                ludy_kernel.uuid_v7() AS doc_id, ludy_kernel.uuid_v7() AS entry_id
         FROM pg_catalog.generate_series(1, 20005) AS g(i)
         UNION ALL
         SELECT $1::uuid, 'C26TAB', 'MATCH2020', '2020-01-10'::date, 1800000::numeric, 180000::numeric, 1980000::numeric, ludy_kernel.uuid_v7(), ludy_kernel.uuid_v7()
         UNION ALL
         SELECT $1::uuid, 'C26TAB', 'IN2026', '2026-01-10'::date, 1800000::numeric, 180000::numeric, 1980000::numeric, ludy_kernel.uuid_v7(), ludy_kernel.uuid_v7()
         UNION ALL
         SELECT $2::uuid, 'C26BIG', 'BIG-' || i, '2026-02-01'::date, 100000::numeric, 10000::numeric, 110000::numeric,
                ludy_kernel.uuid_v7(), ludy_kernel.uuid_v7()
         FROM pg_catalog.generate_series(1, 20001) AS g(i)`,
        [spanEntityId, bigEntityId],
      );
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, direction, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total)
         SELECT $1::uuid, doc_id, entity_id, 'purchase', $2::uuid, series, num, dt, 'VND', sub, vat, tot
         FROM bulk_portal_docs`,
        [org.orgId, partyId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         SELECT $1::uuid, entry_id, dt, 'Hóa đơn ' || num, 'finance.purchase_document', doc_id, entity_id
         FROM bulk_portal_docs`,
        [org.orgId],
      );
      await c.query('COMMIT');
      await c.query('ANALYZE ludy_finance.purchase_document, ludy_finance.journal_entry');
    });

    await importList(
      [
        spec('IN2026', '10/01/2026', { buyerTaxCode: spanTax }),
        spec('MATCH2020', '10/01/2020', { buyerTaxCode: spanTax }),
        spec('MISS2020', '12/01/2020', { buyerTaxCode: spanTax }),
      ],
      '2026-01',
      'purchase',
      spanEntityId,
    );
    const okRes = await rpc('portalList/reconcile', token, { period: '2026-01', direction: 'purchase', legalEntityId: spanEntityId });
    expect(okRes.status, JSON.stringify(okRes.body)).toBe(200);
    const byNum = Object.fromEntries(okRes.body.items.map((i: any) => [i.portal?.number, { outcome: i.outcome, outsidePeriod: i.outsidePeriod }]));
    expect(byNum).toEqual({
      IN2026: { outcome: 'matched', outsidePeriod: false },
      MATCH2020: { outcome: 'matched', outsidePeriod: true },
      MISS2020: { outcome: 'missing', outsidePeriod: true },
    });

    await importList([spec('BIG-1', '01/02/2026', { buyerTaxCode: bigTax })], '2026-02', 'purchase', bigEntityId);
    const overRes = await rpc('portalList/reconcile', token, { period: '2026-02', direction: 'purchase', legalEntityId: bigEntityId });
    expect(overRes.status).toBe(422);
    expect(overRes.body.code).toBe('PERIOD_TOO_LARGE');
  }, 120_000);

  it('accepts head office and branch-code sales on a single-entity org without separate branch entities (#2568)', async () => {
    const token = await tokenFor(owner);
    const singleTax = '0305556667';
    const singleBranch = `${singleTax}-001`;
    const created = await rpc('org/create', token, { name: 'Công ty Một Pháp Nhân', idempotencyKey: randomUUID() }, null);
    expect(created.status).toBe(200);
    const singleOrg = { slug: String(created.body?.slug), orgId: String(created.body?.orgId) };
    expect((await rpc('org/setTaxCode', token, { taxCode: singleTax }, singleOrg.slug)).status).toBe(200);

    const bookSale = async (number: string, date: string, sellerCode: string) => {
      const xml = new TextEncoder().encode(
        FIXTURE.replace('<SHDon>1234</SHDon>', `<SHDon>${number}</SHDon>`)
          .replace('<NLap>2026-09-15</NLap>', `<NLap>${date}</NLap>`)
          .replace(`<MST>${SELLER}</MST>`, '<MST>__SELLER__</MST>')
          .replace(`<MST>${BUYER}</MST>`, '<MST>__BUYER__</MST>')
          .replace('<MST>__SELLER__</MST>', `<MST>${sellerCode}</MST>`)
          .replace('<MST>__BUYER__</MST>', `<MST>${SELLER}</MST>`),
      );
      const sha256 = sha256Hex(xml);
      const storageKey = fileKey(singleOrg.orgId, sha256);
      const generation = await store.put(storageKey, xml);
      const { fileId } = await runtime.execute<{ fileId: string }>(
        'kernel.file.ingest',
        { filename: `hd-single-${number}.xml`, contentType: 'application/xml', sizeBytes: xml.byteLength, sha256, storageKey, generation, source: 'upload' },
        { actor: asUser(owner.userId), orgId: singleOrg.orgId },
      );
      const { proposalId } = await extractAndPropose({ runtime: workerRuntime, store, extractor: null, extract, today: () => '2026-10-17' }, singleOrg.orgId, fileId);
      return runtime.execute<{ documentId: string }>(
        'kernel.proposal.approve',
        { acceptUnverifiedSignature: true, id: proposalId, revision: 1 },
        { actor: asMfa(owner.userId), orgId: singleOrg.orgId, idempotencyKey: randomUUID() },
      );
    };

    await bookSale('8301', '2024-05-03', singleTax);
    await bookSale('8302', '2024-05-04', singleBranch);
    const uploaded = await upload(
      token,
      'ds-single-2024-05.xlsx',
      portalListXlsx([
        saleSpec('8301', '03/05/2024', { sellerTaxCode: singleTax }),
        saleSpec('8302', '04/05/2024', { sellerTaxCode: singleBranch }),
      ]),
      'import',
      singleOrg.slug,
    );
    expect(uploaded.status).toBe(200);
    const imported = await rpc('portalList/import', token, { period: '2024-05', fileId: uploaded.body.files[0].fileId, direction: 'sale' }, singleOrg.slug);
    expect(imported.status, JSON.stringify(imported.body)).toBe(200);
    await importPortalList({ runtime: workerRuntime, store, extract }, singleOrg.orgId, imported.body.listId);

    const reconciled = await rpc('portalList/reconcile', token, { period: '2024-05', direction: 'sale' }, singleOrg.slug);
    expect(reconciled.status, JSON.stringify(reconciled.body)).toBe(200);
    expect(reconciled.body.lists).toEqual([expect.objectContaining({ status: 'done', rowCount: 2, ownSalesCount: 0, otherBuyerCount: 0 })]);
    expect(reconciled.body.summary).toMatchObject({ portalInvoices: 2, matched: 2, missing: 0, notOnPortal: 0 });
  }, 60_000);

  it('decides sales list rows by the reading entity with readSeller, keeps head office and branch entities apart, and counts other entities apart (#2568)', async () => {
    const token = await tokenFor(owner);
    const entities = (await rpc('legalEntities/list', token, undefined)).body as Array<{ id: string; isDefault: boolean; taxCode: string | null }>;
    const defaultEntity = entities.find((e) => e.isDefault)?.id as string;
    const branchCode = `${BUYER}-001`;
    const unregisteredBranch = `${BUYER}-002`;
    const subCode = '0109998887';
    const branchId = entities.find((e) => e.taxCode === branchCode)?.id as string;
    const subId = entities.find((e) => e.taxCode === subCode)?.id as string;
    expect(defaultEntity).toBeTruthy();
    expect(branchId).toBeTruthy();
    expect(subId).toBeTruthy();

    const bookEntitySale = async (number: string, date: string, sellerCode: string, legalEntityId: string, approve = true) => {
      const xml = new TextEncoder().encode(
        FIXTURE.replace('<SHDon>1234</SHDon>', `<SHDon>${number}</SHDon>`)
          .replace('<NLap>2026-09-15</NLap>', `<NLap>${date}</NLap>`)
          .replace(`<MST>${SELLER}</MST>`, '<MST>__SELLER__</MST>')
          .replace(`<MST>${BUYER}</MST>`, '<MST>__BUYER__</MST>')
          .replace('<MST>__SELLER__</MST>', `<MST>${sellerCode}</MST>`)
          .replace('<MST>__BUYER__</MST>', `<MST>${SELLER}</MST>`),
      );
      const sha256 = sha256Hex(xml);
      const storageKey = fileKey(org.orgId, sha256);
      const generation = await store.put(storageKey, xml);
      const { fileId } = await runtime.execute<{ fileId: string }>(
        'kernel.file.ingest',
        { filename: `hd-multi-${number}.xml`, contentType: 'application/xml', sizeBytes: xml.byteLength, sha256, storageKey, generation, source: 'upload', legalEntityId },
        { actor: asUser(owner.userId), orgId: org.orgId },
      );
      const { proposalId } = await extractAndPropose({ runtime: workerRuntime, store, extractor: null, extract, today: () => '2026-10-17' }, org.orgId, fileId);
      if (!approve) return { proposalId };
      return runtime.execute<{ documentId: string }>(
        'kernel.proposal.approve',
        { acceptUnverifiedSignature: true, id: proposalId, revision: 1 },
        { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
      );
    };

    // Period 2024-06: head office (defaultEntity) + unregistered branch (-002), separate branch entity (-001), and distinct sub entity.
    await bookEntitySale('9801', '2024-06-03', BUYER, defaultEntity);
    await bookEntitySale('9802', '2024-06-04', unregisteredBranch, defaultEntity);
    await bookEntitySale('9803', '2024-06-05', branchCode, branchId);
    await bookEntitySale('9804', '2024-06-06', subCode, subId);
    await bookEntitySale('9805', '2024-06-07', subCode, subId, false);

    // 1. Non-default 10-digit entity accepts its own sales (booked + in_inbox + missing), counts head/branch sales apart,
    // and counts inter-entity purchase (head -> sub) in ownSalesCount.
    await importList(
      [
        saleSpec('9804', '06/06/2024', { sellerTaxCode: subCode }),
        saleSpec('9805', '07/06/2024', { sellerTaxCode: subCode }),
        saleSpec('9806', '08/06/2024', { sellerTaxCode: subCode }),
        saleSpec('9801', '03/06/2024', { sellerTaxCode: BUYER }),
        saleSpec('9803', '05/06/2024', { sellerTaxCode: branchCode }),
        saleSpec('9807', '09/06/2024', { sellerTaxCode: BUYER, buyerTaxCode: subCode }),
      ],
      '2024-06',
      'sale',
      subId,
    );
    const subRes = await rpc('portalList/reconcile', token, { period: '2024-06', direction: 'sale', legalEntityId: subId });
    expect(subRes.status, JSON.stringify(subRes.body)).toBe(200);
    expect(subRes.body.lists).toEqual([expect.objectContaining({ status: 'done', rowCount: 3, ownSalesCount: 1, otherBuyerCount: 2 })]);
    expect(Object.fromEntries(subRes.body.items.map((i: any) => [i.portal?.number ?? i.ludy?.number, i.outcome]))).toEqual({
      '9804': 'matched',
      '9805': 'in_inbox',
      '9806': 'missing',
    });
    expect(subRes.body.summary).toMatchObject({ portalInvoices: 3, matched: 1, inInbox: 1, missing: 1, notOnPortal: 0 });

    // 2. Head office accepts its own sales and unregistered branch (-002), while counting branch entity (-001) and sub
    // sales apart (never showing permanent missing rows for branchId in head office reconciliation), and refuses a
    // branch-entity-only list.
    await importList(
      [
        saleSpec('9801', '03/06/2024', { sellerTaxCode: BUYER }),
        saleSpec('9802', '04/06/2024', { sellerTaxCode: unregisteredBranch }),
        saleSpec('9803', '05/06/2024', { sellerTaxCode: branchCode }),
        saleSpec('9804', '06/06/2024', { sellerTaxCode: subCode }),
        saleSpec('9808', '10/06/2024', { sellerTaxCode: branchCode, buyerTaxCode: BUYER }),
      ],
      '2024-06',
      'sale',
      defaultEntity,
    );
    const branchOnlyInHead = await importList([saleSpec('9803', '05/06/2024', { sellerTaxCode: branchCode })], '2024-06', 'sale', defaultEntity);
    const headRes = await rpc('portalList/reconcile', token, { period: '2024-06', direction: 'sale', legalEntityId: defaultEntity });
    expect(headRes.status, JSON.stringify(headRes.body)).toBe(200);
    expect(headRes.body.lists).toEqual([
      expect.objectContaining({ status: 'done', rowCount: 2, ownSalesCount: 1, otherBuyerCount: 2 }),
      expect.objectContaining({ id: branchOnlyInHead.listId, status: 'failed', error: expect.stringContaining(`${branchCode}, không phải của công ty này (${BUYER})`) }),
    ]);
    expect(Object.fromEntries(headRes.body.items.map((i: any) => [i.portal?.number ?? i.ludy?.number, i.outcome]))).toEqual({
      '9801': 'matched',
      '9802': 'matched',
    });
    expect(headRes.body.summary).toMatchObject({ portalInvoices: 2, matched: 2, missing: 0, notOnPortal: 0 });

    // 3. Branch entity (-001) keeps only its own sales and counts head office and sibling -002 sales apart.
    await importList(
      [
        saleSpec('9803', '05/06/2024', { sellerTaxCode: branchCode }),
        saleSpec('9801', '03/06/2024', { sellerTaxCode: BUYER }),
        saleSpec('9802', '04/06/2024', { sellerTaxCode: unregisteredBranch }),
      ],
      '2024-06',
      'sale',
      branchId,
    );
    const branchRes = await rpc('portalList/reconcile', token, { period: '2024-06', direction: 'sale', legalEntityId: branchId });
    expect(branchRes.status, JSON.stringify(branchRes.body)).toBe(200);
    expect(branchRes.body.lists).toEqual([expect.objectContaining({ status: 'done', rowCount: 1, ownSalesCount: 0, otherBuyerCount: 2 })]);
    expect(Object.fromEntries(branchRes.body.items.map((i: any) => [i.portal?.number ?? i.ludy?.number, i.outcome]))).toEqual({
      '9803': 'matched',
    });
    expect(branchRes.body.summary).toMatchObject({ portalInvoices: 1, matched: 1, missing: 0, notOnPortal: 0 });

    // 4. Purchase list drops another entity's sale even when buyerTaxCode is null, and a member scoped to branchId still
    // counts head office sales apart (the worker reads all org tax codes via portalListSource).
    await importList(
      [
        spec('9811', '03/07/2024', { buyerTaxCode: BUYER }),
        spec('9812', '04/07/2024', { sellerTaxCode: subCode, buyerTaxCode: null }),
      ],
      '2024-07',
      'purchase',
      defaultEntity,
    );
    const headPurchaseRes = await rpc('portalList/reconcile', token, { period: '2024-07', direction: 'purchase', legalEntityId: defaultEntity });
    expect(headPurchaseRes.status).toBe(200);
    expect(headPurchaseRes.body.lists).toEqual([expect.objectContaining({ status: 'done', rowCount: 1, ownSalesCount: 0, otherBuyerCount: 1 })]);

    const scopedMember: Account = { subject: randomUUID(), email: 'branch-member@portal.test', session: randomUUID(), userId: '' };
    const scopedMe = await rpc('me/get', await tokenFor(scopedMember), undefined, null);
    expect(scopedMe.status).toBe(200);
    scopedMember.userId = String(scopedMe.body?.userId);
    const scopedInvite = await rpc('org/invite', await tokenFor(owner, { mfa: true }), { email: scopedMember.email, role: 'member', legalEntityIds: [branchId] });
    expect(scopedInvite.status).toBe(200);
    expect((await rpc('invites/accept', await tokenFor(scopedMember), { token: String(scopedInvite.body?.acceptPath).split('#')[1] }, null)).status).toBe(200);
    const scopedToken = await tokenFor(scopedMember);
    const scopedUpload = await upload(
      scopedToken,
      'ds-scoped-2024-07.xlsx',
      portalListXlsx([
        saleSpec('9821', '05/07/2024', { sellerTaxCode: branchCode }),
        saleSpec('9822', '06/07/2024', { sellerTaxCode: BUYER }),
      ]),
    );
    expect(scopedUpload.status).toBe(200);
    const scopedImport = await rpc('portalList/import', scopedToken, { period: '2024-07', fileId: scopedUpload.body.files[0].fileId, direction: 'sale', legalEntityId: branchId });
    expect(scopedImport.status, JSON.stringify(scopedImport.body)).toBe(200);
    await importPortalList({ runtime: workerRuntime, store, extract }, org.orgId, scopedImport.body.listId);
    const scopedReconcile = await rpc('portalList/reconcile', scopedToken, { period: '2024-07', direction: 'sale', legalEntityId: branchId });
    expect(scopedReconcile.status).toBe(200);
    expect(scopedReconcile.body.lists).toEqual([expect.objectContaining({ status: 'done', rowCount: 1, ownSalesCount: 0, otherBuyerCount: 1 })]);
  }, 60_000);

  it('returns the revised XML as sourceFileId for a pending proposal upgraded from a PDF (#2326)', async () => {
    const pdfBytes = new TextEncoder().encode(`%PDF-1.4 hoa don 9830 ${randomUUID()}`);
    const pdfSha = sha256Hex(pdfBytes);
    const pdfKey = fileKey(org.orgId, pdfSha);
    const pdfGen = await store.put(pdfKey, pdfBytes);
    const { fileId: pdfFileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      { filename: 'hd-9830.pdf', contentType: 'application/pdf', sizeBytes: pdfBytes.byteLength, sha256: pdfSha, storageKey: pdfKey, generation: pdfGen, source: 'upload' },
      { actor: asUser(owner.userId), orgId: org.orgId },
    );
    const pdfExtract: ExtractClient = {
      extract: async (kind, bytes) => (kind === 'pdf_text' ? ({ ok: true, kind: 'pdf_text', text: 'x'.repeat(100), pages: 1 } as never) : extract.extract(kind, bytes)),
    };
    const pdfReader = {
      fromText: async () => ({ ...structuredClone(PARSED), source: 'ai' as const, number: '9830', issueDate: '2024-08-05' }),
      fromImage: async () => null,
    };
    const { proposalId } = await extractAndPropose({ runtime: workerRuntime, store, extractor: pdfReader as never, extract: pdfExtract, today: () => '2026-10-17' }, org.orgId, pdfFileId);
    expect(proposalId).toBeTruthy();

    const xmlBytes = invoice('9830', '2024-08-05');
    const xmlSha = sha256Hex(xmlBytes);
    const xmlKey = fileKey(org.orgId, xmlSha);
    const xmlGen = await store.put(xmlKey, xmlBytes);
    const { fileId: xmlFileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      { filename: 'hd-9830.xml', contentType: 'application/xml', sizeBytes: xmlBytes.byteLength, sha256: xmlSha, storageKey: xmlKey, generation: xmlGen, source: 'upload' },
      { actor: asUser(owner.userId), orgId: org.orgId },
    );
    const upgraded = await extractAndPropose({ runtime: workerRuntime, store, extractor: null, extract, today: () => '2026-10-17' }, org.orgId, xmlFileId);
    expect(upgraded.proposalId).toBe(proposalId);

    const stored = await admin(async (c) => (await c.query<{ source_file_id: string }>('SELECT source_file_id FROM ludy_kernel.proposal WHERE id = $1', [proposalId])).rows[0]);
    expect(stored?.source_file_id).toBe(pdfFileId);

    await importList([spec('9830', '05/08/2024')], '2024-08');
    const result = await rpc('portalList/reconcile', await tokenFor(viewer), { period: '2024-08' });
    expect(result.status).toBe(200);
    const row = result.body.items.find((i: any) => i.portal?.number === '9830');
    expect(row).toMatchObject({
      outcome: 'in_inbox',
      ludy: { kind: 'proposal', id: proposalId, sourceFileId: xmlFileId },
    });
    expect(row.ludy.sourceFileId).not.toBe(pdfFileId);
  });

  it('reconciles accurately across > 32 disjoint date windows via the pg_catalog.unnest SQL branch (#2157)', async () => {
    const token = await tokenFor(owner);
    const winTax = '0106665551';
    const winEntityRes = await rpc('legalEntities/create', token, { name: 'Chi nhánh Window Unnest', kind: 'company', taxCode: winTax, parentId: null });
    expect(winEntityRes.status, JSON.stringify(winEntityRes.body)).toBe(200);
    const winEntityId = winEntityRes.body.id as string;

    const isoShift = (baseIso: string, days: number) => new Date(Date.parse(`${baseIso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
    const toDdMmYyyy = (iso: string) => {
      const [y, m, d] = iso.split('-');
      return `${d}/${m}/${y}`;
    };

    const bookWinPurchase = async (number: string, date: string, approve = true) => {
      const xml = new TextEncoder().encode(
        FIXTURE.replace('<SHDon>1234</SHDon>', `<SHDon>${number}</SHDon>`)
          .replace('<NLap>2026-09-15</NLap>', `<NLap>${date}</NLap>`)
          .replace(`<MST>${BUYER}</MST>`, `<MST>${winTax}</MST>`),
      );
      const sha256 = sha256Hex(xml);
      const storageKey = fileKey(org.orgId, sha256);
      const generation = await store.put(storageKey, xml);
      const { fileId } = await runtime.execute<{ fileId: string }>(
        'kernel.file.ingest',
        { filename: `hd-win-${number}.xml`, contentType: 'application/xml', sizeBytes: xml.byteLength, sha256, storageKey, generation, source: 'upload', legalEntityId: winEntityId },
        { actor: asUser(owner.userId), orgId: org.orgId },
      );
      const { proposalId } = await extractAndPropose({ runtime: workerRuntime, store, extractor: null, extract, today: () => '2026-10-17' }, org.orgId, fileId);
      if (!approve) return { proposalId };
      return runtime.execute<{ documentId: string }>(
        'kernel.proposal.approve',
        { acceptUnverifiedSignature: true, id: proposalId, revision: 1 },
        { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
      );
    };

    // 34 out-of-period portal rows spaced 70 days apart (> 63d needed so every +/-31d window stays disjoint) plus 1
    // in-period row in 2026-03 = 35 disjoint windows (> WINDOW_OR_MAX = 32), forcing pg_catalog.unnest for both docs and proposals.
    const windowDates = Array.from({ length: 34 }, (_, i) => isoShift('2018-01-10', i * 70));
    const portalInvoices: PortalInvoiceSpec[] = [
      ...windowDates.map((iso, i) => spec(String(99100 + i), toDdMmYyyy(iso), { buyerTaxCode: winTax })),
      spec('99201', '10/03/2026', { buyerTaxCode: winTax }),
    ];

    // Window 0 (+15d inside +/-31d): matched document.
    await bookWinPurchase('99100', isoShift(windowDates[0]!, 15));
    // Window 15 (-10d inside +/-31d): pending proposal matched via unnest(::text[]) -> in_inbox.
    await bookWinPurchase('99115', isoShift(windowDates[15]!, -10), false);
    // Window 33 (last out-of-period window): matched document.
    await bookWinPurchase('99133', windowDates[33]!);
    // Same numbers as portal rows 10 and 20, placed +35d in the 7-day gap between adjacent +/-31d windows: must stay missing.
    await bookWinPurchase('99110', isoShift(windowDates[10]!, 35));
    await bookWinPurchase('99120', isoShift(windowDates[20]!, 35), false);
    // In-period matched and in-period not_on_portal documents, plus an unrelated historical document outside all windows.
    await bookWinPurchase('99201', '2026-03-10');
    await bookWinPurchase('99202', '2026-03-15');
    await bookWinPurchase('99999', '2024-08-01');

    await importList(portalInvoices, '2026-03', 'purchase', winEntityId);
    const res = await rpc('portalList/reconcile', token, { period: '2026-03', direction: 'purchase', legalEntityId: winEntityId });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.truncated).toBe(false);
    expect(res.body.summary).toMatchObject({
      portalInvoices: 35,
      matched: 3,
      inInbox: 1,
      missing: 31,
      notOnPortal: 1,
      amountMismatch: 0,
      voidInLudy: 0,
      void: 0,
    });

    const byNumber = new Map<string, any>(res.body.items.map((i: any) => [i.portal?.number ?? i.ludy?.number, i]));
    expect(byNumber.get('99100')).toMatchObject({ outcome: 'matched', outsidePeriod: true, ludy: { kind: 'document' } });
    expect(byNumber.get('99115')).toMatchObject({ outcome: 'in_inbox', outsidePeriod: true, ludy: { kind: 'proposal' } });
    expect(byNumber.get('99133')).toMatchObject({ outcome: 'matched', outsidePeriod: true, ludy: { kind: 'document' } });
    expect(byNumber.get('99110')).toMatchObject({ outcome: 'missing', outsidePeriod: true, ludy: null });
    expect(byNumber.get('99120')).toMatchObject({ outcome: 'missing', outsidePeriod: true, ludy: null });
    expect(byNumber.get('99201')).toMatchObject({ outcome: 'matched', outsidePeriod: false, ludy: { kind: 'document' } });
    expect(byNumber.get('99202')).toMatchObject({ outcome: 'not_on_portal', outsidePeriod: false, ludy: { kind: 'document' } });
    expect(byNumber.has('99999')).toBe(false);
  }, 60_000);

  it('reconciles foreign-currency documents and pending proposals against foreign portal amounts and catches currency mismatch (#963)', async () => {
    const token = await tokenFor(owner);
    const fxTax = '0108887772';
    const fxEntityRes = await rpc('legalEntities/create', token, { name: 'Chi nhánh Ngoại tệ', kind: 'company', taxCode: fxTax, parentId: null });
    expect(fxEntityRes.status, JSON.stringify(fxEntityRes.body)).toBe(200);
    const fxEntityId = fxEntityRes.body.id as string;

    const bookFx = async (number: string, currency: string, rate: string, approveDoc: boolean) => {
      const xml = new TextEncoder().encode(
        FIXTURE.replace('<SHDon>1234</SHDon>', `<SHDon>${number}</SHDon>`)
          .replace('<NLap>2026-09-15</NLap>', '<NLap>2026-04-10</NLap>')
          .replace(`<MST>${BUYER}</MST>`, `<MST>${fxTax}</MST>`)
          .replace('<DVTTe>VND</DVTTe>', `<DVTTe>${currency}</DVTTe>`)
          .replace('<TGia>1</TGia>', `<TGia>${rate}</TGia>`)
          .replace('<DGia>1000000</DGia><ThTien>1000000</ThTien>', '<DGia>100</DGia><ThTien>100</ThTien>')
          .replace('<DGia>500000</DGia><ThTien>1000000</ThTien>', '<DGia>50</DGia><ThTien>100</ThTien>')
          .replace('<ThTien>200000</ThTien>', '<ThTien>20</ThTien>')
          .replaceAll('<ThTien>1800000</ThTien>', '<ThTien>180</ThTien>')
          .replace('<TThue>180000</TThue>', '<TThue>18</TThue>')
          .replace('<TgTCThue>1800000</TgTCThue>', '<TgTCThue>180</TgTCThue>')
          .replace('<TgTThue>180000</TgTThue>', '<TgTThue>18</TgTThue>')
          .replace('<TgTTTBSo>1980000</TgTTTBSo>', '<TgTTTBSo>198</TgTTTBSo>'),
      );
      const sha256 = sha256Hex(xml);
      const storageKey = fileKey(org.orgId, sha256);
      const generation = await store.put(storageKey, xml);
      const { fileId } = await runtime.execute<{ fileId: string }>(
        'kernel.file.ingest',
        { filename: `fx-${number}.xml`, contentType: 'application/xml', sizeBytes: xml.byteLength, sha256, storageKey, generation, source: 'upload', legalEntityId: fxEntityId },
        { actor: asUser(owner.userId), orgId: org.orgId },
      );
      const { proposalId } = await extractAndPropose({ runtime: workerRuntime, store, extractor: null, extract, today: () => '2026-04-15' }, org.orgId, fileId);
      if (!approveDoc) return { proposalId };
      return runtime.execute<{ documentId: string }>(
        'kernel.proposal.approve',
        { acceptUnverifiedSignature: true, id: proposalId, revision: 1 },
        { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
      );
    };

    // 7001: approved USD 198 (booked at 25,000 = 4,950,000 VND); 7002: pending USD 198 proposal; 7003: approved EUR 198 vs USD portal row; 7004: approved USD 198 vs differing portal total.
    await bookFx('7001', 'USD', '25000', true);
    await bookFx('7002', 'USD', '25000', false);
    await bookFx('7003', 'EUR', '27000', true);
    await bookFx('7004', 'USD', '25000', true);

    await importList(
      [
        spec('7001', '10/04/2026', { buyerTaxCode: fxTax, currency: 'USD', subtotal: 180, vat: 18, total: 198 }),
        spec('7002', '10/04/2026', { buyerTaxCode: fxTax, currency: 'USD', subtotal: 180, vat: 18, total: 198 }),
        spec('7003', '10/04/2026', { buyerTaxCode: fxTax, currency: 'USD', subtotal: 180, vat: 18, total: 198 }),
        spec('7004', '10/04/2026', { buyerTaxCode: fxTax, currency: 'USD', subtotal: 180, vat: 18, total: 205 }),
      ],
      '2026-04',
      'purchase',
      fxEntityId,
    );

    const res = await rpc('portalList/reconcile', token, { period: '2026-04', direction: 'purchase', legalEntityId: fxEntityId });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const byNumber = new Map<string, any>(res.body.items.map((i: any) => [i.portal?.number ?? i.ludy?.number, i]));
    expect(byNumber.get('7001')).toMatchObject({ outcome: 'matched', differences: [], ludy: { currency: 'USD', vatAmount: '18.0000', total: '198.0000' } });
    expect(byNumber.get('7002')).toMatchObject({ outcome: 'in_inbox', differences: [], ludy: { currency: 'USD', vatAmount: '18', total: '198' } });
    expect(byNumber.get('7003')).toMatchObject({ outcome: 'amount_mismatch', differences: ['currency'] });
    expect(byNumber.get('7004')).toMatchObject({ outcome: 'amount_mismatch', differences: ['total'] });
  });

  it('rejects soft-deleted files and files uploaded for another legal entity on portal_list.import (#8357)', async () => {
    const token = await tokenFor(owner);
    const otherEntityRes = await rpc('legalEntities/create', token, { name: 'Chi nhánh cổng thuế 8357', kind: 'company', taxCode: '0108357002', parentId: null });
    expect(otherEntityRes.status, JSON.stringify(otherEntityRes.body)).toBe(200);
    const otherEntityId = String(otherEntityRes.body.id);

    const deletedBytes = portalListXlsx([spec('83571', '05/05/2026')]);
    const deletedSha = sha256Hex(deletedBytes);
    const deletedKey = fileKey(org.orgId, deletedSha);
    const deletedGen = await store.put(deletedKey, deletedBytes);
    const deletedFileId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.file (
           org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes,
           source, created_by, upload_entity_id, original_deleted_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'import', $9, NULL, pg_catalog.now())`,
        [
          org.orgId,
          deletedFileId,
          deletedSha,
          deletedKey,
          deletedGen,
          'deleted-portal-8357.xlsx',
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          deletedBytes.byteLength,
          owner.userId,
        ],
      ),
    );
    const deletedImport = await rpc('portalList/import', token, { period: '2026-05', fileId: deletedFileId });
    expect(deletedImport).toMatchObject({ status: 409, body: { code: 'FILE_ORIGINAL_DELETED' } });

    const scopedBytes = portalListXlsx([spec('83572', '05/05/2026')]);
    const scopedSha = sha256Hex(scopedBytes);
    const scopedKey = fileKey(org.orgId, scopedSha);
    const scopedGen = await store.put(scopedKey, scopedBytes);
    const { fileId: scopedFileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: 'other-entity-portal-8357.xlsx',
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        sizeBytes: scopedBytes.byteLength,
        sha256: scopedSha,
        storageKey: scopedKey,
        generation: scopedGen,
        source: 'import',
        legalEntityId: otherEntityId,
      },
      { actor: asUser(owner.userId), orgId: org.orgId },
    );
    const wrongEntityImport = await rpc('portalList/import', token, { period: '2026-05', fileId: scopedFileId });
    expect(wrongEntityImport).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });

    const sameEntityImport = await rpc('portalList/import', token, { period: '2026-05', fileId: scopedFileId, legalEntityId: otherEntityId });
    expect(sameEntityImport.status, JSON.stringify(sameEntityImport.body)).toBe(200);
  });

  it('supports 3-way VND totals, POS/checkResultKind filtering, inline warnings, and streaming xlsx export with org/entity isolation (#8833)', async () => {
    const token = await tokenFor(owner);
    const outsiderToken = await tokenFor(outsider);
    const cqtEntityRes = await rpc('legalEntities/create', token, { name: 'Phap nhan CQT 8833', kind: 'company', taxCode: '0108833001', parentId: null });
    expect(cqtEntityRes.status, JSON.stringify(cqtEntityRes.body)).toBe(200);
    const cqtEntityId = String(cqtEntityRes.body.id);
    const otherEntityRes = await rpc('legalEntities/create', token, { name: 'Phap nhan khac 8833', kind: 'company', taxCode: '0108833002', parentId: null });
    expect(otherEntityRes.status, JSON.stringify(otherEntityRes.body)).toBe(200);
    const otherEntityId = String(otherEntityRes.body.id);

    await importList(
      [
        spec('88331', '10/06/2026', {
          buyerTaxCode: '0108833001',
          series: 'C26TAA',
          subtotal: 1000000,
          vat: 100000,
          total: 1100000,
          check: 'Đã cấp mã hóa đơn',
        }),
        spec('88332', '12/06/2026', {
          buyerTaxCode: '0108833001',
          series: 'K26TAA',
          subtotal: 2000000,
          vat: 200000,
          total: 2200000,
          check: 'Cục Thuế đã nhận không mã',
        }),
        spec('88333', '15/06/2026', {
          buyerTaxCode: '0108833001',
          series: 'C26MAA',
          subtotal: 500000,
          vat: 50000,
          total: 550000,
          check: 'Cục Thuế đã nhận hóa đơn có mã khởi tạo từ máy tính tiền',
        }),
      ],
      '2026-06',
      'purchase',
      cqtEntityId,
    );

    const full = await rpc('portalList/reconcile', token, { period: '2026-06', direction: 'purchase', legalEntityId: cqtEntityId });
    expect(full.status, JSON.stringify(full.body)).toBe(200);
    expect(full.body.threeWayVnd).toMatchObject({
      portalTotalVnd: '3850000',
      portalVatVnd: '350000',
      filesTotalVnd: '0',
      booksTotalVnd: '0',
      portalMinusFilesVnd: '3850000',
      portalMinusBooksVnd: '3850000',
      portalCount: 3,
    });
    expect(full.body.channelCounts).toEqual({ all: 3, einvoice: 2, posCashRegister: 1, coded: 1, uncodedReceived: 1, posCoded: 1 });

    const posFiltered = await rpc('portalList/reconcile', token, {
      period: '2026-06',
      direction: 'purchase',
      legalEntityId: cqtEntityId,
      channel: 'pos_cash_register',
    });
    expect(posFiltered.status).toBe(200);
    expect(posFiltered.body.items).toHaveLength(1);
    expect(posFiltered.body.items[0]).toMatchObject({ channel: 'pos_cash_register', checkResultKind: 'pos_coded' });
    expect(posFiltered.body.threeWayVnd.portalTotalVnd).toBe('550000');

    const uncodedFiltered = await rpc('portalList/reconcile', token, {
      period: '2026-06',
      direction: 'purchase',
      legalEntityId: cqtEntityId,
      checkResultKind: 'uncoded_received',
    });
    expect(uncodedFiltered.status).toBe(200);
    expect(uncodedFiltered.body.items).toHaveLength(1);
    expect(uncodedFiltered.body.items[0]?.portal?.number).toBe('88332');

    // Legal entity isolation: otherEntityId sees 0 rows in 2026-06
    const isolatedEntity = await rpc('portalList/reconcile', token, { period: '2026-06', direction: 'purchase', legalEntityId: otherEntityId });
    expect(isolatedEntity.status).toBe(200);
    expect(isolatedEntity.body.items).toHaveLength(0);
    expect(isolatedEntity.body.threeWayVnd.portalTotalVnd).toBe('0');

    // Streaming .xlsx export via RPC
    const exported = await rpc('portalList/exportXlsx', token, {
      period: '2026-06',
      direction: 'purchase',
      legalEntityId: cqtEntityId,
      channel: 'pos_cash_register',
    });
    expect(exported.status, JSON.stringify(exported.body)).toBe(200);
    expect(exported.body.filename).toBe('doi-chieu-cqt-purchase-2026-06-pos_cash_register.xlsx');
    expect(exported.body.rowCount).toBe(1);
    const xlsxBytes = Buffer.from(exported.body.xlsxBase64, 'base64');
    expect(xlsxBytes[0]).toBe(0x50);
    expect(xlsxBytes[1]).toBe(0x4b);

    // Org boundary: outsider cannot export org's portal list
    const forbiddenExport = await rpc('portalList/exportXlsx', outsiderToken, { period: '2026-06', direction: 'purchase', legalEntityId: cqtEntityId });
    expect(forbiddenExport.status).toBe(403);
  });

  it('categorizes A/B/C/D documents, suppresses B/C/D from not_on_portal, filters and exports with org/entity isolation (#8834)', async () => {
    const token = await tokenFor(owner);
    const outsiderToken = await tokenFor(outsider);
    const catEntityRes = await rpc('legalEntities/create', token, { name: 'Phap nhan ABCD 8834', kind: 'company', taxCode: '0108834001', parentId: null });
    expect(catEntityRes.status, JSON.stringify(catEntityRes.body)).toBe(200);
    const catEntityId = String(catEntityRes.body.id);
    const otherCatEntityRes = await rpc('legalEntities/create', token, { name: 'Phap nhan khac 8834', kind: 'company', taxCode: '0108834002', parentId: null });
    expect(otherCatEntityRes.status, JSON.stringify(otherCatEntityRes.body)).toBe(200);
    const otherCatEntityId = String(otherCatEntityRes.body.id);

    await admin(async (c) => {
      const partyRow = await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.party WHERE org_id = $1 AND tax_code = $2 LIMIT 1`, [org.orgId, SELLER]);
      const vnPartyId = partyRow.rows[0]?.id as string;
      const nsnnPartyId = randomUUID();
      const foreignPartyId = randomUUID();
      const form01PartyId = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, tax_code)
         VALUES ($1, $2, 'organization', 'Kho bac Nha nuoc 8834', NULL),
                ($1, $3, 'organization', 'Foreign Cloud SaaS Inc', NULL),
                ($1, $4, 'person', 'Ho nong dan 8834', NULL)`,
        [org.orgId, nsnnPartyId, foreignPartyId, form01PartyId],
      );
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');

      // 1) Category A domestic e-invoice missing from portal -> MUST stay not_on_portal
      const docA = randomUUID();
      const jeA = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, direction, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, 'purchase', $4, 'C26TAA', '8834A', '2026-07-10', 'VND', 1000000, 100000, 1100000)`,
        [org.orgId, docA, catEntityId, vnPartyId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-07-10', 'Hoa don trong nuoc A', 'finance.purchase_document', $3, $4)`,
        [org.orgId, jeA, docA, catEntityId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '642', 1000000, 0, $3), ($1, $2, 2, '1331', 100000, 0, $3), ($1, $2, 3, '331', 0, 1100000, $3)`,
        [org.orgId, jeA, catEntityId],
      );

      // 2) Category B NSNN state budget receipt (account 3334) -> MUST NOT inflate not_on_portal
      const docB = randomUUID();
      const jeB = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, direction, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, 'purchase', $4, 'GNT', '8834B', '2026-07-11', 'VND', 2500000, 0, 2500000)`,
        [org.orgId, docB, catEntityId, nsnnPartyId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-07-11', 'Giay nop tien NSNN', 'finance.purchase_document', $3, $4)`,
        [org.orgId, jeB, docB, catEntityId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '3334', 2500000, 0, $3), ($1, $2, 2, '1121', 0, 2500000, $3)`,
        [org.orgId, jeB, catEntityId],
      );

      // 3) Category C foreign currency supplier invoice -> MUST NOT inflate not_on_portal
      const docC = randomUUID();
      const jeC = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, direction, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, exchange_rate, exchange_rate_source, foreign_subtotal, foreign_vat_amount, foreign_total)
         VALUES ($1, $2, $3, 'purchase', $4, 'INV', '8834C', '2026-07-12', 'USD', 2500000, 0, 2500000, 25000, 'invoice', 100, 0, 100)`,
        [org.orgId, docC, catEntityId, foreignPartyId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-07-12', 'Foreign SaaS invoice', 'finance.purchase_document', $3, $4)`,
        [org.orgId, jeC, docC, catEntityId],
      );

      // 4) Category D 01/TNDN without invoice number & zero VAT -> MUST NOT inflate not_on_portal
      const docD = randomUUID();
      const jeD = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, direction, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, 'purchase', $4, '', '', '2026-07-13', 'VND', 600000, 0, 600000)`,
        [org.orgId, docD, catEntityId, form01PartyId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-07-13', 'Bang ke 01/TNDN khong hoa don', 'finance.purchase_document', $3, $4)`,
        [org.orgId, jeD, docD, catEntityId],
      );

      await c.query('COMMIT');
    });

    // Import one CQT portal row for 2026-07 so reconciliation runs
    await importList(
      [spec('8834P', '10/07/2026', { buyerTaxCode: '0108834001', series: 'C26TAA', subtotal: 500000, vat: 50000, total: 550000 })],
      '2026-07',
      'purchase',
      catEntityId,
    );

    const full = await rpc('portalList/reconcile', token, { period: '2026-07', direction: 'purchase', legalEntityId: catEntityId });
    expect(full.status, JSON.stringify(full.body)).toBe(200);
    // Only 8834A is not_on_portal; B/C/D are reconciled 2-way as matched
    expect(full.body.summary).toMatchObject({ portalInvoices: 1, missing: 1, notOnPortal: 1, matched: 0 });
    expect(full.body.categoryCounts).toEqual({ A: 2, B: 1, C: 1, D: 1 });

    // Filter by docCategory='B'
    const onlyB = await rpc('portalList/reconcile', token, {
      period: '2026-07',
      direction: 'purchase',
      legalEntityId: catEntityId,
      docCategory: 'B',
    });
    expect(onlyB.status).toBe(200);
    expect(onlyB.body.items).toHaveLength(1);
    expect(onlyB.body.items[0]).toMatchObject({ docCategory: 'B', outcome: 'matched', ludy: { number: '8834B' } });
    expect(onlyB.body.summary.notOnPortal).toBe(0);
    expect(onlyB.body.categoryCounts).toEqual({ A: 2, B: 1, C: 1, D: 1 });
    expect(onlyB.body.threeWayVnd).toMatchObject({ portalTotalVnd: '0', booksTotalVnd: '2500000' });

    // Export .xlsx filtered by docCategory='B'
    const exportedB = await rpc('portalList/exportXlsx', token, {
      period: '2026-07',
      direction: 'purchase',
      legalEntityId: catEntityId,
      docCategory: 'B',
    });
    expect(exportedB.status, JSON.stringify(exportedB.body)).toBe(200);
    expect(exportedB.body.filename).toBe('doi-chieu-cqt-purchase-2026-07-cat-B.xlsx');
    expect(exportedB.body.rowCount).toBe(1);
    const xlsxBytes = Buffer.from(exportedB.body.xlsxBase64, 'base64');
    expect(xlsxBytes[0]).toBe(0x50);
    expect(xlsxBytes[1]).toBe(0x4b);

    // Legal entity isolation
    const isolated = await rpc('portalList/reconcile', token, { period: '2026-07', direction: 'purchase', legalEntityId: otherCatEntityId });
    expect(isolated.status).toBe(200);
    expect(isolated.body.items).toHaveLength(0);
    expect(isolated.body.categoryCounts).toEqual({ A: 0, B: 0, C: 0, D: 0 });

    // Org boundary isolation
    const forbidden = await rpc('portalList/reconcile', outsiderToken, {
      period: '2026-07',
      direction: 'purchase',
      legalEntityId: catEntityId,
      docCategory: 'B',
    });
    expect(forbidden.status).toBe(403);
  });
});
