// Cash and bank vouchers (issue #327) on a real PostgreSQL 17, through the HTTP API where a user would act: entering a
// phiếu chi, phiếu thu, báo Có or báo Nợ (inbox.request), approving it like any posting (R3: owners and admins, fresh
// MFA, four-eyes), the voucher numbers per org and type, the journal entry with the party on 131 and 331, payables and
// receivables per party in the ledger reports, reversal through the existing path, and the database rules every writer
// is held to (numbering, the cash account of the type, the entry by commit, append-only, tenancy).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import type { ExtractClient } from '@ludy/extract-contract';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import { Runtime, fileKey, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { cashRows, extractAndPropose, financeCommands, financeQueries, type CashVoucher } from '@ludy/mod-finance';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { inProcessExtract } from './extract-service.ts';
import { TEST_MANIFESTS } from './manifests.ts';
import { contextToken } from './context-token.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const FIXTURE = readFileSync(new URL('../../extract/test/fixtures/einvoice-basic.xml', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-cash-vouchers-327';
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

const account = (name: string): Account => ({ subject: randomUUID(), email: `${name}@vouchers-327.test`, session: randomUUID(), userId: '' });
const suite = ADMIN ? describe : describe.skip;

suite('cash and bank vouchers (#327)', () => {
  const dbName = `ludy_test_vouchers_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let runtime: Runtime;
  let workerPool: pg.Pool;
  let workerRuntime: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();
  let extract: ExtractClient;
  const owner = account('owner');
  const adminUser = account('admin');
  const member = account('member');
  const viewer = account('viewer');
  const outsider = account('outsider');
  let org = { slug: '', orgId: '' };
  let other = { slug: '', orgId: '' };
  // The vendor of the recorded purchase, a customer and the other org's party.
  let vendor = { id: '', total: '' };
  let customer = '';
  let otherParty = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: owner.session });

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

  const ask = async (who: Account, input: Record<string, unknown>, slug = org.slug) =>
    rpc('inbox/request', await tokenFor(who), { command: 'finance.voucher.record', input, idempotencyKey: randomUUID() }, slug);
  const approve = async (who: Account, id: string, slug = org.slug) =>
    rpc('inbox/approve', await tokenFor(who, { mfa: true }), { acceptUnverifiedSignature: true, id, revision: 1, idempotencyKey: randomUUID() }, slug);
  const payment = (amount: string, extra: Record<string, unknown> = {}) => ({
    type: 'cash_payment',
    date: '2026-09-20',
    cashAccount: '1111',
    partyId: vendor.id,
    personName: 'Nguyễn Văn An',
    description: 'Trả tiền hàng HĐ 1234',
    lines: [{ account: '331', amount }],
    ...extra,
  });

  async function join(who: Account, role: string, slug: string) {
    const invite = await rpc('org/invite', await tokenFor(owner, { mfa: true }), { email: who.email, role }, slug);
    expect(invite.status).toBe(200);
    expect((await rpc('invites/accept', await tokenFor(who), { token: String(invite.body?.acceptPath).split('#')[1] }, null)).status).toBe(200);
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
    pool = createPool({ connectionString: appUrl, max: 6 });
    db = createDb(pool);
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

    for (const who of [owner, adminUser, member, viewer, outsider]) {
      const me = await rpc('me/get', await tokenFor(who), undefined, null);
      expect(me.status).toBe(200);
      who.userId = String(me.body?.userId);
    }
    const created = await rpc('org/create', await tokenFor(owner), { name: 'Công ty Thu Chi', idempotencyKey: randomUUID() }, null);
    org = { slug: String(created.body?.slug), orgId: String(created.body?.orgId) };
    await join(adminUser, 'admin', org.slug);
    await join(member, 'member', org.slug);
    await join(viewer, 'viewer', org.slug);
    const second = await rpc('org/create', await tokenFor(outsider), { name: 'Công ty Khác', idempotencyKey: randomUUID() }, null);
    other = { slug: String(second.body?.slug), orgId: String(second.body?.orgId) };

    // A purchase on credit from the fixture's supplier: 331 owed to that vendor.
    const bytes = new Uint8Array(FIXTURE);
    const sha256 = sha256Hex(bytes);
    const storageKey = fileKey(org.orgId, sha256);
    const generation = await store.put(storageKey, bytes);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      { filename: 'hd.xml', contentType: 'application/xml', sizeBytes: bytes.byteLength, sha256, storageKey, generation, source: 'upload' },
      { actor: asUser(owner.userId), orgId: org.orgId },
    );
    const proposal = await extractAndPropose({ runtime: workerRuntime, store, extractor: null, extract, today: () => '2026-10-13' }, org.orgId, fileId);
    // The owner uploaded it, so the admin approves (four-eyes).
    const recorded = await approve(adminUser, String(proposal.proposalId));
    expect(recorded.status).toBe(200);
    const [doc] = await admin(
      async (c) => (await c.query('SELECT party_id, total::text AS total FROM ludy_finance.purchase_document WHERE id = $1', [recorded.body.documentId])).rows,
    );
    vendor = { id: doc.party_id, total: doc.total.replace(/\.0+$/, '') };
    customer = randomUUID();
    otherParty = randomUUID();
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, name, tax_code) VALUES ($1, $2, 'Công ty Khách Hàng', '0312345675')`, [org.orgId, customer]);
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, name) VALUES ($1, $2, 'Đối tác của tổ chức khác')`, [other.orgId, otherParty]);
    });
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

  let paymentEntry = '';
  let paymentVoucher = '';

  it('enters a phiếu chi as a member and shows it in the Inbox as a voucher', async () => {
    const asked = await ask(member, payment(vendor.total));
    expect(asked).toMatchObject({ status: 200, body: { proposalId: expect.any(String) } });
    const id = String(asked.body.proposalId);
    const listed = await rpc('inbox/list', await tokenFor(owner), { status: 'pending' });
    expect((listed.body as any[]).find((p) => p.id === id)).toMatchObject({
      kind: 'finance.cash_voucher',
      title: `Phiếu chi 1.980.000 đ: Trả tiền hàng HĐ 1234 (${(await vendorName()) as string})`,
      total: vendor.total,
      issueDate: '2026-09-20',
      direction: null,
      failedChecks: 0,
    });
    const detail = await rpc('inbox/get', await tokenFor(owner), { id });
    expect(detail.body).toMatchObject({
      payload: null,
      reversal: null,
      voucher: {
        type: 'cash_payment',
        cashAccount: '1111',
        party: { id: vendor.id },
        personName: 'Nguyễn Văn An',
        lines: [{ account: '331', amount: vendor.total }],
        total: vendor.total,
      },
      canApprove: true,
      canEdit: false,
    });
    // The member who entered it may not approve (only owners and admins post).
    expect((await rpc('inbox/get', await tokenFor(member), { id })).body).toMatchObject({ canApprove: false, approveReason: 'not_eligible' });

    // Approving needs a fresh second factor (R3).
    expect((await rpc('inbox/approve', await tokenFor(owner), { acceptUnverifiedSignature: true, id, revision: 1, idempotencyKey: randomUUID() })).body).toMatchObject({ code: 'STEP_UP_REQUIRED' });
    const approved = await approve(owner, id);
    expect(approved).toMatchObject({ status: 200, body: { voucherId: expect.any(String), journalEntryId: expect.any(String) } });
    paymentEntry = String(approved.body.journalEntryId);
    paymentVoucher = String(approved.body.voucherId);
    // The Inbox shows the code the voucher was given (#509).
    expect((await rpc('inbox/get', await tokenFor(owner), { id })).body).toMatchObject({
      status: 'executed',
      result: { voucherId: paymentVoucher, journalEntryId: paymentEntry, voucherCode: 'PC00001' },
    });
  });

  async function vendorName() {
    const [p] = await admin(async (c) => (await c.query('SELECT name FROM ludy_kernel.party WHERE id = $1', [vendor.id])).rows);
    return p.name as string;
  }

  it('numbers the voucher, posts Dr 331 for the vendor and Cr 1111, and clears the vendor in the payables', async () => {
    const vouchers = await rpc('vouchers/list', await tokenFor(viewer), {});
    expect(vouchers.body.more).toBe(false);
    expect(vouchers.body.items).toEqual([
      {
        id: paymentVoucher,
        type: 'cash_payment',
        number: 1,
        code: 'PC00001',
        date: '2026-09-20',
        cashAccount: '1111',
        party: { id: vendor.id, name: await vendorName(), taxCode: expect.any(String) },
        personName: 'Nguyễn Văn An',
        description: 'Trả tiền hàng HĐ 1234',
        amount: expect.stringMatching(/^1980000(\.0+)?$/),
        journalEntryId: paymentEntry,
        reversal: null,
        proposalId: expect.any(String),
      },
    ]);
    const entry = await rpc('journal/get', await tokenFor(viewer), { id: paymentEntry });
    expect(entry.body).toMatchObject({
      entryDate: '2026-09-20',
      description: `PC00001 Trả tiền hàng HĐ 1234 (${await vendorName()})`,
      sourceType: 'finance.cash_voucher',
      sourceId: paymentVoucher,
      voucher: { id: paymentVoucher, type: 'cash_payment', code: 'PC00001', partyName: await vendorName() },
    });
    const lines = await admin(
      async (c) =>
        (await c.query('SELECT line_no, account_code, debit::text, credit::text, party_id FROM ludy_finance.journal_line WHERE entry_id = $1 ORDER BY line_no', [paymentEntry]))
          .rows,
    );
    expect(lines).toEqual([
      { line_no: 1, account_code: '331', debit: '1980000.0000', credit: '0.0000', party_id: vendor.id },
      { line_no: 2, account_code: '1111', debit: '0.0000', credit: '1980000.0000', party_id: null },
    ]);
    // The purchase raised the vendor's payable in September and the payment settled it.
    const ledger = await rpc('ledger/period', await tokenFor(viewer), { period: '2026-09' });
    const row = (ledger.body.payables.rows as any[]).find((r) => r.partyId === vendor.id);
    expect(row).toMatchObject({ opening: '0', increase: '1980000', decrease: '1980000', closing: '0' });
    expect(ledger.body.trialBalance.balanced).toBe(true);
    const [audit] = await admin(
      async (c) => (await c.query(`SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.voucher.record' AND outcome = 'ok'`, [org.orgId])).rows,
    );
    expect(audit?.detail).toMatchObject({ voucher_type: 'cash_payment', number: 1, lines: 1 });
    const approval = await admin(
      async (c) =>
        (
          await c.query(`SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.proposal.approve' AND outcome = 'ok' AND target_id = $2`, [
            org.orgId,
            vouchers.body.items[0].proposalId,
          ])
        ).rows,
    );
    expect(approval[0]?.detail).toMatchObject({ aal: 'aal2', policy: { P12: 'pass', P10: 'pass' } });
  });

  it('holds four-eyes: the owner who entered a phiếu thu cannot approve it while an admin can', async () => {
    const asked = await ask(owner, {
      type: 'cash_receipt',
      date: '2026-09-25',
      cashAccount: '1111',
      partyId: customer,
      description: 'Khách hàng ứng trước',
      lines: [{ account: '131', amount: '5000000' }],
    });
    const id = String(asked.body.proposalId);
    expect((await rpc('inbox/get', await tokenFor(owner), { id })).body).toMatchObject({ canApprove: false, approveReason: 'four_eyes' });
    expect((await approve(owner, id)).body).toMatchObject({ code: 'FOUR_EYES_REQUIRED' });
    const approved = await approve(adminUser, id);
    expect(approved.status).toBe(200);
    const vouchers = (await rpc('vouchers/list', await tokenFor(viewer), { type: 'cash_receipt' })).body.items as any[];
    expect(vouchers.map((v) => v.code)).toEqual(['PT00001']);
    // An advance from the customer: a credit balance of 131 for that customer.
    const ledger = await rpc('ledger/period', await tokenFor(viewer), { period: '2026-09' });
    expect((ledger.body.receivables.rows as any[]).find((r) => r.partyId === customer)).toMatchObject({ increase: '0', decrease: '5000000', closing: '-5000000' });
  });

  it('numbers each type on its own, gapless and once each when approved at the same time', async () => {
    const credit = await ask(member, {
      type: 'bank_credit',
      date: '2026-09-26',
      cashAccount: '1121',
      partyId: customer,
      description: 'Khách hàng chuyển khoản',
      lines: [{ account: '131', amount: '7000000' }],
    });
    expect((await approve(owner, String(credit.body.proposalId))).status).toBe(200);
    const asked = await Promise.all(['100000', '200000', '300000'].map((amount) => ask(member, payment(amount))));
    // A rejected voucher takes no number.
    const rejected = await ask(member, payment('999'));
    expect((await rpc('inbox/reject', await tokenFor(owner), { id: rejected.body.proposalId })).status).toBe(200);
    const results = await Promise.all(asked.map((a, i) => approve(i % 2 ? adminUser : owner, String(a.body.proposalId))));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    const vouchers = (await rpc('vouchers/list', await tokenFor(viewer), {})).body.items as any[];
    expect(vouchers.filter((v) => v.type === 'cash_payment').map((v) => v.number).sort()).toEqual([1, 2, 3, 4]);
    expect(vouchers.filter((v) => v.type === 'bank_credit').map((v) => v.code)).toEqual(['BC00001']);
  });

  it('refuses vouchers that cannot be posted, before and at approval', async () => {
    const refused = async (input: Record<string, unknown>) => (await ask(member, input)).body;
    expect(await refused(payment('1000', { partyId: null }))).toMatchObject({ code: 'VOUCHER_INVALID', data: { problems: ['PARTY_REQUIRED'] } });
    expect(await refused(payment('1000', { cashAccount: '1121' }))).toMatchObject({ code: 'VOUCHER_INVALID', data: { problems: ['CASH_ACCOUNT_TYPE'] } });
    expect(await refused(payment('1000', { lines: [{ account: '1111', amount: '1000' }] }))).toMatchObject({ code: 'VOUCHER_INVALID', data: { problems: ['LINE_IS_CASH_ACCOUNT'] } });
    expect(await refused(payment('1000', { lines: [{ account: '6429', amount: '1000' }] }))).toMatchObject({ code: 'UNKNOWN_ACCOUNT' });
    expect(await refused(payment('1000', { partyId: randomUUID() }))).toMatchObject({ code: 'PARTY_NOT_FOUND' });
    // Another org's party is not found either.
    expect(await refused(payment('1000', { partyId: otherParty }))).toMatchObject({ code: 'PARTY_NOT_FOUND' });
    expect((await ask(member, payment('0'))).status).toBe(400);
    // VND books still reject fractional dong at the handler's book-currency scale guard (AMOUNT_SCALE),
    // while amounts past 4 decimal places fail schema validation directly.
    expect(await ask(member, payment('1.5'))).toMatchObject({ status: 422, body: { code: 'AMOUNT_SCALE' } });
    expect((await ask(member, payment('1.12345'))).status).toBe(400);
    // A viewer may not enter a voucher.
    expect(await ask(viewer, payment('1000'))).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });

    // A sub-account deactivated after the voucher was entered is refused when it is approved.
    expect((await rpc('accounts/create', await tokenFor(owner), { parentCode: '1111', code: '1111.HCM', name: 'Quỹ chi nhánh HCM' })).status).toBe(200);
    const asked = await ask(member, payment('1000', { cashAccount: '1111.HCM' }));
    expect(asked.status).toBe(200);
    expect((await rpc('accounts/update', await tokenFor(owner), { code: '1111.HCM', active: false })).status).toBe(200);
    expect((await approve(owner, String(asked.body.proposalId))).body).toMatchObject({ code: 'ACCOUNT_INACTIVE' });
    expect((await rpc('inbox/get', await tokenFor(owner), { id: asked.body.proposalId })).body).toMatchObject({ status: 'pending' });
  });

  it('approves a voucher in a bulk approval with its own result', async () => {
    const asked = await ask(member, {
      type: 'bank_debit',
      date: '2026-09-28',
      cashAccount: '1121',
      description: 'Phí chuyển khoản tháng 9',
      lines: [{ account: '6422', amount: '22000' }],
    });
    const id = String(asked.body.proposalId);
    const result = await rpc('inbox/approveMany', await tokenFor(owner, { mfa: true }), { items: [{ id, revision: 1, acceptUnverifiedSignature: true }], idempotencyKey: randomUUID() });
    expect(result.body).toEqual({ results: [{ id, outcome: 'approved', journalEntryId: expect.any(String), voucherId: expect.any(String) }] });
    const vouchers = (await rpc('vouchers/list', await tokenFor(viewer), { type: 'bank_debit' })).body.items as any[];
    expect(vouchers).toEqual([expect.objectContaining({ code: 'BN00001', party: null, amount: expect.stringMatching(/^22000(\.0+)?$/) })]);
  });

  it('reverses a voucher through the existing path; it keeps its number and the payable comes back', async () => {
    const asked = await rpc('inbox/request', await tokenFor(member), {
      command: 'finance.journal.reverse',
      input: { entryId: paymentEntry, entryDate: '2026-09-30', reason: 'Chi nhầm' },
      idempotencyKey: randomUUID(),
    });
    expect(asked.status).toBe(200);
    const approved = await approve(adminUser, String(asked.body.proposalId));
    expect(approved).toMatchObject({ status: 200, body: { reversedEntryId: paymentEntry } });
    const vouchers = (await rpc('vouchers/list', await tokenFor(viewer), { type: 'cash_payment' })).body.items as any[];
    expect(vouchers.find((v) => v.id === paymentVoucher)).toMatchObject({ code: 'PC00001', reversal: { id: approved.body.journalEntryId, entryDate: '2026-09-30' } });
    const ledger = await rpc('ledger/period', await tokenFor(viewer), { period: '2026-09' });
    // 1 980 000 owed, 600 000 of it paid by the three later vouchers: the reversed 1 980 000 is owed again. The reversal
    // counts as a credit of 331 (an increase), as every reversal does in these reports (#321).
    expect((ledger.body.payables.rows as any[]).find((r) => r.partyId === vendor.id)).toMatchObject({ decrease: '2580000', increase: '3960000', closing: '1380000' });
    // A new voucher takes the next number; the reversed one is never reused.
    const next = await ask(member, payment('1000'));
    expect((await approve(owner, String(next.body.proposalId))).status).toBe(200);
    expect(((await rpc('vouchers/list', await tokenFor(viewer), { type: 'cash_payment' })).body.items as any[])[0]).toMatchObject({ code: 'PC00005' });
  });

  it('lists the parties of both sides for the voucher picker, vendors only by default', async () => {
    const vendors = (await rpc('parties/list', await tokenFor(viewer), {})).body as any[];
    expect(vendors.map((p) => p.id)).toContain(vendor.id);
    const all = (await rpc('parties/list', await tokenFor(viewer), { all: true })).body as any[];
    expect(all.map((p) => p.id)).toEqual(expect.arrayContaining([vendor.id, customer]));
    expect(all.map((p) => p.id)).not.toContain(otherParty);
  });

  it('keeps vouchers to their org', async () => {
    expect((await rpc('vouchers/list', await tokenFor(outsider), {}, other.slug)).body).toEqual({ items: [], more: false });
    expect((await rpc('vouchers/list', await tokenFor(outsider), {}, org.slug)).status).toBe(403);
    // The other org numbers from 1.
    const asked = await ask(outsider, { ...payment('1000'), partyId: otherParty }, other.slug);
    expect(asked.status).toBe(200);
    expect((await approve(outsider, String(asked.body.proposalId), other.slug)).status).toBe(200);
    expect(((await rpc('vouchers/list', await tokenFor(outsider), {}, other.slug)).body.items as any[]).map((v) => v.code)).toEqual(['PC00001']);
  });

  it('reads one voucher by its id for its print view: the row the list shows, its reversal, and null for an id that is not there or is another org\'s (#6814)', async () => {
    const token = await tokenFor(viewer);
    const cashPayments = (await rpc('vouchers/list', token, { type: 'cash_payment' })).body.items as any[];
    // The first voucher was reversed by an earlier test: the row carries its reversal, and the voucher keeps its number.
    const reversed = cashPayments.find((v) => v.id === paymentVoucher);
    expect(reversed).toMatchObject({ code: 'PC00001', reversal: { entryDate: '2026-09-30' } });
    const one = await rpc('vouchers/get', token, { id: paymentVoucher });
    expect(one.status).toBe(200);
    expect(one.body).toEqual({ ...reversed, legalEntityId: expect.any(String) });
    // A voucher that is not reversed has no reversal, and names the entry that posted it.
    const plain = cashPayments.find((v) => v.reversal === null);
    expect(plain.journalEntryId).toBeTruthy();
    expect((await rpc('vouchers/get', token, { id: plain.id })).body).toEqual({ ...plain, legalEntityId: expect.any(String) });
    // Both belong to the org's one legal entity.
    expect((one.body as any).legalEntityId).toBe(((await rpc('vouchers/get', token, { id: plain.id })).body as any).legalEntityId);
    // An id that is not there, and another org's voucher asked in this org, answer null: nothing tells whether it exists.
    expect((await rpc('vouchers/get', token, { id: randomUUID() })).body).toBeNull();
    const theirs = ((await rpc('vouchers/list', await tokenFor(outsider), {}, other.slug)).body.items as any[])[0];
    expect(theirs).toMatchObject({ code: 'PC00001' });
    expect((await rpc('vouchers/get', token, { id: theirs.id })).body).toBeNull();
    // Each org reads its own, and not the other's.
    expect((await rpc('vouchers/get', await tokenFor(outsider), { id: theirs.id }, other.slug)).body).toEqual({ ...theirs, legalEntityId: expect.any(String) });
    expect((await rpc('vouchers/get', await tokenFor(outsider), { id: paymentVoucher }, other.slug)).body).toBeNull();
    // The caller needs no role beyond reading the org: a non-member is refused as for the list.
    expect((await rpc('vouchers/get', await tokenFor(outsider), { id: paymentVoucher }, org.slug)).status).toBe(403);
  });

  it('holds every writer to the numbering, the cash account, the entry and append-only', async () => {
    const asApp = async <T>(fn: (c: pg.Client) => Promise<T>) => {
      const url = new URL(adminUrl);
      url.username = 'ludy_app';
      url.password = 'test-app-pw';
      const c = new pg.Client({ connectionString: url.toString() });
      await c.connect();
      try {
        await c.query('BEGIN');
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [org.orgId, contextToken(owner.userId, org.orgId)]);
        return await fn(c);
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
        await c.end();
      }
    };
    const insert = (c: pg.Client, values: Record<string, unknown>) => {
      const row = { org_id: org.orgId, voucher_type: 'cash_payment', voucher_date: '2026-09-30', cash_account: '1111', description: 'x', amount: '1', ...values };
      const cols = Object.keys(row);
      return c.query(
        `INSERT INTO ludy_finance.cash_voucher (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING number`,
        Object.values(row),
      );
    };
    // The trigger gives the next number whatever the writer asks for (the command's insert never names one).
    const numbered = await asApp(async (c) => (await insert(c, { number: 1 })).rows[0].number);
    expect(numbered).toBe(6);
    // A bank account on a cash voucher, and the reverse, are refused.
    await expect(asApp((c) => insert(c, { cash_account: '1121' }))).rejects.toMatchObject({ code: '23514', constraint: 'cash_voucher_account_matches_type' });
    await expect(asApp((c) => insert(c, { voucher_type: 'bank_debit' }))).rejects.toMatchObject({ code: '23514' });
    // A voucher without its journal entry cannot commit.
    await expect(
      asApp(async (c) => {
        await insert(c, {});
        await c.query('COMMIT');
      }),
    ).rejects.toMatchObject({ code: '23514', message: expect.stringContaining('must be posted as a journal entry') });
    // Vouchers never change and are never deleted, even by the database owner.
    await expect(asApp((c) => c.query(`UPDATE ludy_finance.cash_voucher SET amount = 1 WHERE id = $1`, [paymentVoucher]))).rejects.toMatchObject({ code: '42501' });
    await expect(admin((c) => c.query(`DELETE FROM ludy_finance.cash_voucher WHERE id = $1`, [paymentVoucher]))).rejects.toThrow(/append-only/);
    // Another org's row is refused by row security.
    await expect(asApp((c) => insert(c, { org_id: other.orgId }))).rejects.toMatchObject({ code: '42501' });
    // An entry that does not move the cash account by the amount is refused at commit (as the database owner, who may
    // write the ledger directly).
    await expect(
      admin(async (c) => {
        await c.query('BEGIN');
        try {
          const id = randomUUID();
          const entry = randomUUID();
          await c.query(
            `INSERT INTO ludy_finance.cash_voucher (org_id, id, voucher_type, voucher_date, cash_account, description, amount) VALUES ($1, $2, 'cash_receipt', '2026-09-30', '1111', 'x', 100)`,
            [org.orgId, id],
          );
          await c.query(
            `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id) VALUES ($1, $2, '2026-09-30', 'x', 'finance.cash_voucher', $3)`,
            [org.orgId, entry, id],
          );
          await c.query(
            `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit) VALUES ($1, $2, 1, '1111', 90, 0), ($1, $2, 2, '711', 0, 90)`,
            [org.orgId, entry],
          );
          await c.query('COMMIT');
        } catch (error) {
          await c.query('ROLLBACK');
          throw error;
        }
      }),
    ).rejects.toMatchObject({ code: '23514', message: expect.stringContaining('does not move 1111 by the voucher amount') });
  });

  it('refuses at request time a voucher whose proposal could never be approved (#509)', async () => {
    // A party whose stored tax code is longer than a voucher holds (zCashVoucherProposal): the proposal would be refused
    // at approval, and abort every bulk approval it is part of, so it is never stored.
    const odd = randomUUID();
    await admin((c) => c.query(`INSERT INTO ludy_kernel.party (org_id, id, name, tax_code) VALUES ($1, $2, 'Đối tác mã dài', $3)`, [org.orgId, odd, '0'.repeat(25)]));
    const count = async () =>
      Number((await admin(async (c) => (await c.query(`SELECT count(*) AS n FROM ludy_kernel.proposal WHERE org_id = $1 AND kind = 'finance.cash_voucher'`, [org.orgId])).rows))[0].n);
    const before = await count();
    const refused = await ask(member, payment('1000', { partyId: odd }));
    expect(refused).toMatchObject({ status: 422, body: { code: 'VOUCHER_INVALID', data: { problems: ['PROPOSAL_INVALID'], fields: ['party.taxCode'] } } });
    expect(await count()).toBe(before);
  });

  it('approves two mixed-type bulk batches at the same time without a deadlock (#509)', async () => {
    const receipt = (amount: string) => ({
      type: 'cash_receipt',
      date: '2026-09-29',
      cashAccount: '1111',
      partyId: customer,
      description: 'Khách hàng trả nợ',
      lines: [{ account: '131', amount }],
    });
    // Entered one after another, so their ids (time-ordered) run r1 < p1 < p2 < r2. In id order the first batch would
    // take the PT numbering lock then PC, and the second PC then PT: the order that deadlocked.
    const ids: string[] = [];
    for (const input of [receipt('11000'), payment('12000', { date: '2026-09-29' }), payment('13000', { date: '2026-09-29' }), receipt('14000')]) {
      const asked = await ask(member, input);
      expect(asked.status).toBe(200);
      ids.push(String(asked.body.proposalId));
    }
    expect([...ids].sort()).toEqual(ids);
    const [r1, p1, p2, r2] = ids as [string, string, string, string];
    const batch = async (items: string[]) =>
      rpc('inbox/approveMany', await tokenFor(owner, { mfa: true }), { items: items.map((id) => ({ id, revision: 1, acceptUnverifiedSignature: true })), idempotencyKey: randomUUID() });
    const [first, second] = await Promise.all([batch([r1, p1]), batch([p2, r2])]);
    for (const result of [first, second]) {
      expect(result.status).toBe(200);
      expect((result.body.results as any[]).map((r) => r.outcome)).toEqual(['approved', 'approved']);
    }
    // Each type numbered once each, with no gap.
    const listed = (await rpc('vouchers/list', await tokenFor(viewer), { from: '2026-09-29', to: '2026-09-29' })).body.items as any[];
    expect(listed.filter((v) => v.type === 'cash_receipt').map((v) => v.number).sort()).toEqual([2, 3]);
    expect(listed.filter((v) => v.type === 'cash_payment')).toHaveLength(2);
  });

  it('lists vouchers a page at a time, newest first, and says when older ones follow (#509)', async () => {
    // 120 more vouchers in the other org, written as the database owner with triggers off (each would otherwise need its
    // own approved proposal and journal entry); the list reads only the voucher rows, entries are optional.
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(`SET LOCAL session_replication_role = replica`);
      for (let i = 0; i < 120; i += 1) {
        await c.query(
          `INSERT INTO ludy_finance.cash_voucher (org_id, voucher_type, number, voucher_date, cash_account, description, amount) VALUES ($1, 'cash_payment', $2, $3, '1111', 'Chi lẻ', 1)`,
          [other.orgId, i + 2, `2026-08-${String((i % 28) + 1).padStart(2, '0')}`],
        );
      }
      await c.query('COMMIT');
    });
    const token = await tokenFor(outsider);
    const first = (await rpc('vouchers/list', token, {}, other.slug)).body;
    expect(first.items).toHaveLength(100);
    expect(first.more).toBe(true);
    const last = first.items.at(-1);
    const second = (await rpc('vouchers/list', token, { before: { date: last.date, id: last.id } }, other.slug)).body;
    expect(second).toMatchObject({ more: false });
    expect(second.items).toHaveLength(21);
    const all = [...first.items, ...second.items] as any[];
    expect(new Set(all.map((v) => v.id)).size).toBe(121);
    // Newest date first, then newest voucher first: each row comes after the one before it.
    const key = (v: any) => `${v.date}|${v.id}`;
    expect(all.map(key)).toEqual(all.map(key).sort().reverse());
    expect(all[0]).toMatchObject({ code: 'PC00001', date: '2026-09-20' });
  });

  it('exports posted phiếu thu and phiếu chi in the MISA SME templates, without reversed vouchers (#657)', async () => {
    const posted = async (input: Record<string, unknown>) => {
      const asked = await ask(member, input);
      expect(asked.status).toBe(200);
      const approved = await approve(owner, String(asked.body.proposalId));
      expect(approved.status).toBe(200);
      return approved.body as { voucherId: string; journalEntryId: string };
    };
    const paid = await posted(
      payment('300000', {
        date: '2026-11-03',
        lines: [
          { account: '331', amount: '250000', memo: 'HĐ 77' },
          { account: '6422', amount: '50000' },
        ],
      }),
    );
    const received = await posted({ type: 'cash_receipt', date: '2026-11-04', cashAccount: '1111', partyId: customer, personName: 'Trần Thị Bình', description: 'Thu tiền hàng', lines: [{ account: '131', amount: '700000' }] });
    // A payment reversed in the same month leaves the export.
    const undone = await posted(payment('1000', { date: '2026-11-05' }));
    const reversal = await rpc('inbox/request', await tokenFor(member), {
      command: 'finance.journal.reverse',
      input: { entryId: undone.journalEntryId, entryDate: '2026-11-06', reason: 'Chi nhầm' },
      idempotencyKey: randomUUID(),
    });
    expect((await approve(adminUser, String(reversal.body.proposalId))).status).toBe(200);

    const november = { from: '2026-11-01', to: '2026-11-30' };
    const codeOf = new Map(((await rpc('vouchers/list', await tokenFor(viewer), november)).body.items as any[]).map((v) => [v.id, v.code]));
    const asViewer = { actor: asUser(viewer.userId), orgId: org.orgId };
    const payments = await runtime.query<any[]>('finance.vouchers.cash', { ...november, type: 'cash_payment' }, asViewer);
    expect(payments).toEqual([
      {
        // The cash voucher's own id: the key a push to an accounting system uses, the same across revisions of its journal entry (#3901).
        sourceId: paid.voucherId,
        type: 'cash_payment',
        code: codeOf.get(paid.voucherId),
        numberPeriod: '2026',
        date: '2026-11-03',
        cashAccount: '1111',
        // The party's own id too: a push to MISA looks a party with no tax code up by it (#4124).
        party: { id: expect.any(String), name: await vendorName(), taxCode: expect.any(String), address: expect.toSatisfy((a: unknown) => a === null || typeof a === 'string') },
        personName: 'Nguyễn Văn An',
        description: 'Trả tiền hàng HĐ 1234',
        lines: [
          { lineNo: 1, account: '331', amount: expect.stringMatching(/^250000(\.0+)?$/), memo: 'HĐ 77' },
          { lineNo: 2, account: '6422', amount: expect.stringMatching(/^50000(\.0+)?$/), memo: 'Trả tiền hàng HĐ 1234' },
        ],
      },
    ]);
    const receipts = await runtime.query<any[]>('finance.vouchers.cash', { ...november, type: 'cash_receipt' }, asViewer);
    expect(receipts).toMatchObject([{ sourceId: received.voucherId, code: codeOf.get(received.voucherId), personName: 'Trần Thị Bình', cashAccount: '1111', lines: [{ account: '131', amount: expect.stringMatching(/^700000(\.0+)?$/) }] }]);
    expect(receipts[0].party).toMatchObject({ name: expect.any(String) });

    // Viewers may download (same roles as the other exports); each download writes its audit row first.
    for (const [path, name, format, entries] of [
      ['receipts', 'ludy-misa-phieu-thu-', 'misa_sme_cash_receipts', 1],
      ['payments', 'ludy-misa-phieu-chi-', 'misa_sme_cash_payments', 1],
    ] as const) {
      const response = await app.request(`/api/export/misa/${path}.xlsx?from=2026-11-01&to=2026-11-30`, { headers: { authorization: `Bearer ${await tokenFor(viewer)}`, 'x-ludy-org': org.slug } });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-disposition')).toContain(name);
      const bytes = new Uint8Array(await response.arrayBuffer());
      expect(String.fromCharCode(bytes[0] ?? 0, bytes[1] ?? 0)).toBe('PK');
      const audits = await admin(
        async (c) => (await c.query(`SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.journal.export' AND outcome = 'ok'`, [org.orgId])).rows,
      );
      expect(audits.map((a) => a.detail)).toContainEqual({ entries, format, from: '2026-11-01', to: '2026-11-30' });
    }
    // A bad date is refused before any file is built; another org's member gets nothing of this org.
    const bad = await app.request('/api/export/misa/payments.xlsx?from=2026-13-01', { headers: { authorization: `Bearer ${await tokenFor(viewer)}`, 'x-ludy-org': org.slug } });
    expect(bad.status).toBe(422);
    const foreign = await app.request('/api/export/misa/payments.xlsx', { headers: { authorization: `Bearer ${await tokenFor(outsider)}`, 'x-ludy-org': org.slug } });
    expect(foreign.status).toBe(403);
    // The other org's export holds its own posted vouchers only (rows written without an entry are not posted).
    const theirList = (await rpc('vouchers/list', await tokenFor(outsider), { type: 'cash_payment' }, other.slug)).body.items as any[];
    const theirs = await runtime.query<any[]>('finance.vouchers.cash', { type: 'cash_payment' }, { actor: asUser(outsider.userId), orgId: other.orgId });
    expect(theirs.map((v) => v.code).sort()).toEqual(theirList.filter((v) => v.journalEntryId && !v.reversal).map((v) => v.code).sort());
    expect(theirs.flatMap((v) => v.lines.map((l: any) => l.memo))).not.toContain('HĐ 77');
  });

  it('exports posted giấy báo Có and báo Nợ in the MISA SME deposit templates, without reversed vouchers (#657)', async () => {
    const posted = async (input: Record<string, unknown>) => {
      const asked = await ask(member, input);
      expect(asked.status).toBe(200);
      const approved = await approve(owner, String(asked.body.proposalId));
      expect(approved.status).toBe(200);
      return approved.body as { voucherId: string; journalEntryId: string };
    };
    const credited = await posted({ type: 'bank_credit', date: '2026-12-02', cashAccount: '1121', partyId: customer, personName: 'Trần Thị Bình', description: 'Khách chuyển khoản tháng 12', lines: [{ account: '131', amount: '900000', memo: 'HĐ 88' }] });
    const debited = await posted({
      type: 'bank_debit',
      date: '2026-12-03',
      cashAccount: '1121',
      personName: 'Nguyễn Văn An',
      description: 'Phí ngân hàng tháng 12',
      lines: [
        { account: '6422', amount: '22000' },
        { account: '6421', amount: '3000', memo: 'Phí SMS' },
      ],
    });
    // A báo Nợ reversed in the same month leaves the export, a payment of the cash box is not a báo Nợ.
    const undone = await posted({ type: 'bank_debit', date: '2026-12-04', cashAccount: '1121', description: 'Chi nhầm', lines: [{ account: '6422', amount: '1000' }] });
    await posted(payment('4000', { date: '2026-12-05' }));
    const reversal = await rpc('inbox/request', await tokenFor(member), {
      command: 'finance.journal.reverse',
      input: { entryId: undone.journalEntryId, entryDate: '2026-12-06', reason: 'Chi nhầm' },
      idempotencyKey: randomUUID(),
    });
    expect((await approve(adminUser, String(reversal.body.proposalId))).status).toBe(200);

    const december = { from: '2026-12-01', to: '2026-12-31' };
    const codeOf = new Map(((await rpc('vouchers/list', await tokenFor(viewer), december)).body.items as any[]).map((v) => [v.id, v.code]));
    const asViewer = { actor: asUser(viewer.userId), orgId: org.orgId };
    const credits = await runtime.query<any[]>('finance.vouchers.cash', { ...december, type: 'bank_credit' }, asViewer);
    expect(credits).toMatchObject([
      { type: 'bank_credit', code: codeOf.get(credited.voucherId), date: '2026-12-02', cashAccount: '1121', personName: 'Trần Thị Bình', lines: [{ lineNo: 2, account: '131', amount: expect.stringMatching(/^900000(\.0+)?$/), memo: 'HĐ 88' }] },
    ]);
    expect(credits[0].party).toMatchObject({ name: expect.any(String) });
    const debits = await runtime.query<any[]>('finance.vouchers.cash', { ...december, type: 'bank_debit' }, asViewer);
    expect(debits).toMatchObject([
      {
        type: 'bank_debit',
        code: codeOf.get(debited.voucherId),
        date: '2026-12-03',
        cashAccount: '1121',
        party: null,
        lines: [
          { lineNo: 1, account: '6422', amount: expect.stringMatching(/^22000(\.0+)?$/) },
          { lineNo: 2, account: '6421', amount: expect.stringMatching(/^3000(\.0+)?$/), memo: 'Phí SMS' },
        ],
      },
    ]);
    // The cash box's own vouchers never come out as bank ones.
    expect(await runtime.query<any[]>('finance.vouchers.cash', { ...december, type: 'cash_payment' }, asViewer)).toHaveLength(1);

    // Viewers may download (same roles as the other exports); each download writes its audit row first.
    for (const [path, name, format, entries] of [
      ['bank-receipts', 'ludy-misa-bao-co-', 'misa_sme_bank_credits', 1],
      ['bank-payments', 'ludy-misa-bao-no-', 'misa_sme_bank_debits', 1],
    ] as const) {
      const response = await app.request(`/api/export/misa/${path}.xlsx?from=2026-12-01&to=2026-12-31`, { headers: { authorization: `Bearer ${await tokenFor(viewer)}`, 'x-ludy-org': org.slug } });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-disposition')).toContain(name);
      const bytes = new Uint8Array(await response.arrayBuffer());
      expect(String.fromCharCode(bytes[0] ?? 0, bytes[1] ?? 0)).toBe('PK');
      const audits = await admin(
        async (c) => (await c.query(`SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.journal.export' AND outcome = 'ok'`, [org.orgId])).rows,
      );
      expect(audits.map((a) => a.detail)).toContainEqual({ entries, format, from: '2026-12-01', to: '2026-12-31' });
    }
    // A bad date is refused before any file is built; another org's member gets nothing of this org; the other org's
    // own export holds none of this org's vouchers.
    for (const path of ['bank-receipts', 'bank-payments']) {
      const bad = await app.request(`/api/export/misa/${path}.xlsx?from=2026-13-01`, { headers: { authorization: `Bearer ${await tokenFor(viewer)}`, 'x-ludy-org': org.slug } });
      expect(bad.status).toBe(422);
      const foreign = await app.request(`/api/export/misa/${path}.xlsx`, { headers: { authorization: `Bearer ${await tokenFor(outsider)}`, 'x-ludy-org': org.slug } });
      expect(foreign.status).toBe(403);
    }
    for (const type of ['bank_credit', 'bank_debit']) {
      expect(await runtime.query<any[]>('finance.vouchers.cash', { type }, { actor: asUser(outsider.userId), orgId: other.orgId })).toEqual([]);
    }
  });

  // #2346: the series reset every year (#1401), so a range over New Year holds two vouchers with the same code. MISA groups
  // the rows of its import by voucher number, so the two must not share one.
  it('exports a range over two years with a different voucher number for each year (#2346)', async () => {
    const posted = async (input: Record<string, unknown>) => {
      const asked = await ask(member, input);
      expect(asked.status).toBe(200);
      expect((await approve(owner, String(asked.body.proposalId))).status).toBe(200);
    };
    // A báo Có of 2026 of its own, so the test does not lean on the ones before it; its number is n of 2026, and 2027
    // starts again at 1, so the n-th voucher of 2027 has the same code.
    await posted({ type: 'bank_credit', date: '2026-12-20', cashAccount: '1121', partyId: customer, personName: 'Trần Thị Bình', description: 'Khách chuyển khoản tháng 12', lines: [{ account: '131', amount: '600000', memo: 'HĐ 90' }] });
    const asViewer = { actor: asUser(viewer.userId), orgId: org.orgId };
    const range = { from: '2026-12-15', to: '2027-01-31', type: 'bank_credit' } as const;
    const [last2026] = await runtime.query<CashVoucher[]>('finance.vouchers.cash', range, asViewer);
    const number = Number(last2026?.code.slice(2));
    expect(number).toBeGreaterThan(0);
    for (let n = 1; n <= number; n++) {
      await posted({ type: 'bank_credit', date: `2027-01-${String(3 + n).padStart(2, '0')}`, cashAccount: '1121', partyId: customer, personName: 'Trần Thị Bình', description: 'Khách chuyển khoản tháng 1', lines: [{ account: '131', amount: '700000', memo: `HĐ 9${n}` }] });
    }
    const vouchers = await runtime.query<CashVoucher[]>('finance.vouchers.cash', range, asViewer);
    expect(vouchers).toHaveLength(1 + number);
    expect(vouchers.map((v) => v.numberPeriod)).toEqual(['2026', ...Array.from({ length: number }, () => '2027')]);
    // The case the issue describes: one code in two years.
    expect(vouchers.at(-1)?.code).toBe(last2026?.code);
    const rows = vouchers.flatMap(cashRows);
    expect(rows.map((r) => r.voucherNo)).toEqual(vouchers.map((v) => `CRBC${v.numberPeriod}${v.code.slice(2)}`));
    expect(new Set(rows.map((r) => r.voucherNo)).size).toBe(1 + number);
    // The download of that range works, and a voucher keeps its number when the range shrinks to its own year.
    const response = await app.request('/api/export/misa/bank-receipts.xlsx?from=2026-12-01&to=2027-01-31', { headers: { authorization: `Bearer ${await tokenFor(viewer)}`, 'x-ludy-org': org.slug } });
    expect(response.status).toBe(200);
    const only2027 = await runtime.query<CashVoucher[]>('finance.vouchers.cash', { from: '2027-01-01', to: '2027-01-31', type: 'bank_credit' }, asViewer);
    expect(only2027.flatMap(cashRows).map((r) => r.voucherNo)).toEqual(rows.slice(1).map((r) => r.voucherNo));
  });

  it('books 515 gain and 635 loss when settling foreign-currency invoices, closes rounding residue, enforces triggers and frees balance on reversal (#963)', async () => {
    const usdXml = (num: string, rate = '25000', date = '2026-09-15') =>
      new TextEncoder().encode(
        FIXTURE.toString('utf8')
          .replace('<SHDon>1234</SHDon>', `<SHDon>${num}</SHDon>`)
          .replace('<NLap>2026-09-15</NLap>', `<NLap>${date}</NLap>`)
          .replace('<DVTTe>VND</DVTTe>', '<DVTTe>USD</DVTTe>')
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

    // Book USD 198 purchase at 25,000 -> 4,950,000 VND on 331.
    const bytes = usdXml('9631');
    const sha256 = sha256Hex(bytes);
    const storageKey = fileKey(org.orgId, sha256);
    const generation = await store.put(storageKey, bytes);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      { filename: 'usd-9631.xml', contentType: 'application/xml', sizeBytes: bytes.byteLength, sha256, storageKey, generation, source: 'upload' },
      { actor: asUser(owner.userId), orgId: org.orgId },
    );
    const prop = await extractAndPropose({ runtime: workerRuntime, store, extractor: null, extract, today: () => '2026-10-13' }, org.orgId, fileId);
    const invApproved = await approve(adminUser, String(prop.proposalId));
    expect(invApproved.status, JSON.stringify(invApproved.body)).toBe(200);
    const fxDocId = String(invApproved.body.documentId);
    const fxInvEntryId = String(invApproved.body.journalEntryId);

    const open1 = await rpc('vouchers/openForeignInvoices', await tokenFor(viewer), { partyId: vendor.id, direction: 'purchase' });
    expect(open1.status).toBe(200);
    expect(open1.body).toEqual([
      expect.objectContaining({
        documentId: fxDocId,
        number: '9631',
        currency: 'USD',
        bookRate: '25000',
        foreignTotal: '198',
        bookTotal: '4950000',
        remainingForeign: '198',
        remainingBookVnd: '4950000',
      }),
    ]);

    // Stale concurrency check: ask two proposals for USD 100 each (rate 25,500 -> paid 2,550,000, book 2,500,000, loss 635 = 50,000), approve first.
    const part1Req = await ask(member, {
      type: 'bank_debit',
      date: '2026-10-14',
      cashAccount: '1121',
      partyId: vendor.id,
      description: 'Tra dot 1 HD 9631 USD',
      lines: [{ account: '331', amount: '2550000', fxSettlement: { documentId: fxDocId, foreignAmount: '100', exchangeRate: '25500' } }],
    });
    expect(part1Req.status, JSON.stringify(part1Req.body)).toBe(200);

    // Asking for > remaining foreign balance up front is refused.
    const overReq = await ask(member, {
      type: 'bank_debit',
      date: '2026-10-14',
      cashAccount: '1121',
      partyId: vendor.id,
      description: 'Over settle',
      lines: [{ account: '331', amount: '5000000', fxSettlement: { documentId: fxDocId, foreignAmount: '200', exchangeRate: '25000' } }],
    });
    expect(overReq.status).toBe(409);
    expect(overReq.body.code).toBe('FX_INVOICE_OVERSETTLED');

    const part1Stale = await ask(member, {
      type: 'bank_debit',
      date: '2026-10-15',
      cashAccount: '1121',
      partyId: vendor.id,
      description: 'Duplicate full request before dot 1 approval',
      lines: [{ account: '331', amount: '4950000', fxSettlement: { documentId: fxDocId, foreignAmount: '198', exchangeRate: '25000' } }],
    });
    expect(part1Stale.status).toBe(200);

    const part1Done = await approve(adminUser, String(part1Req.body.proposalId));
    expect(part1Done.status, JSON.stringify(part1Done.body)).toBe(200);

    // Approving stale full proposal now fails with FX_INVOICE_OVERSETTLED.
    const staleApprove = await approve(adminUser, String(part1Stale.body.proposalId));
    expect(staleApprove.status).toBe(409);
    expect(staleApprove.body.code).toBe('FX_INVOICE_OVERSETTLED');

    const part1Lines = await admin(
      async (c) =>
        (
          await c.query<{ account_code: string; debit: string; credit: string; party_id: string | null }>(
            'SELECT account_code, debit::text, credit::text, party_id FROM ludy_finance.journal_line WHERE org_id = $1 AND entry_id = $2 ORDER BY line_no',
            [org.orgId, part1Done.body.journalEntryId],
          )
        ).rows,
    );
    expect(part1Lines).toEqual([
      { account_code: '331', debit: '2500000.0000', credit: '0.0000', party_id: vendor.id },
      { account_code: '635', debit: '50000.0000', credit: '0.0000', party_id: null },
      { account_code: '1121', debit: '0.0000', credit: '2550000.0000', party_id: null },
    ]);

    // While settled, reversing the original purchase document is refused with FX_SETTLEMENT_EXISTS.
    const revDocAttempt = await rpc('inbox/request', await tokenFor(member), {
      command: 'finance.journal.reverse',
      input: { entryId: fxInvEntryId, entryDate: '2026-10-16', reason: 'Thu dao hoa don da tra' },
      idempotencyKey: randomUUID(),
    });
    expect(revDocAttempt.status).toBe(409);
    expect(revDocAttempt.body.code).toBe('FX_SETTLEMENT_EXISTS');

    // Final settlement of remaining USD 98 at LOWER rate 24,500 -> paid 2,401,000, book 2,450,000, gain 515 = 49,000.
    const part2Req = await ask(member, {
      type: 'bank_debit',
      date: '2026-10-16',
      cashAccount: '1121',
      partyId: vendor.id,
      description: 'Tra dot cuoi HD 9631 USD',
      lines: [{ account: '331', amount: '2401000', fxSettlement: { documentId: fxDocId, foreignAmount: '98', exchangeRate: '24500' } }],
    });
    expect(part2Req.status, JSON.stringify(part2Req.body)).toBe(200);
    const part2Done = await approve(adminUser, String(part2Req.body.proposalId));
    expect(part2Done.status, JSON.stringify(part2Done.body)).toBe(200);

    const part2Lines = await admin(
      async (c) =>
        (
          await c.query<{ account_code: string; debit: string; credit: string; party_id: string | null }>(
            'SELECT account_code, debit::text, credit::text, party_id FROM ludy_finance.journal_line WHERE org_id = $1 AND entry_id = $2 ORDER BY line_no',
            [org.orgId, part2Done.body.journalEntryId],
          )
        ).rows,
    );
    expect(part2Lines).toEqual([
      { account_code: '331', debit: '2450000.0000', credit: '0.0000', party_id: vendor.id },
      { account_code: '515', debit: '0.0000', credit: '49000.0000', party_id: null },
      { account_code: '1121', debit: '0.0000', credit: '2401000.0000', party_id: null },
    ]);

    // Fully settled: no longer in openForeignInvoices; vouchers/list includes fxSettlements.
    expect((await rpc('vouchers/openForeignInvoices', await tokenFor(viewer), { partyId: vendor.id, direction: 'purchase' })).body).toEqual([]);
    const listRes = await rpc('vouchers/list', await tokenFor(viewer), { from: '2026-10-14', to: '2026-10-16' });
    expect(listRes.status).toBe(200);
    const part2Voucher = (listRes.body.items as any[]).find((v) => v.id === part2Done.body.voucherId);
    expect(part2Voucher?.fxSettlements).toEqual([
      expect.objectContaining({
        documentId: fxDocId,
        currency: 'USD',
        foreignAmount: '98',
        bookRate: '25000',
        settlementRate: '24500',
        bookVnd: '2450000',
        paidVnd: '2401000',
        fxDiffAccount: '515',
        fxDiffVnd: '49000',
      }),
    ]);

    // Export via MISA SME cashRows on part 2 (bank_debit with 515 FX gain): bank line gets paid 2,401,000 and gain offsets 331 -> 515 (49,000).
    const exportedDebits = await runtime.query<CashVoucher[]>(
      'finance.vouchers.cash',
      { from: '2026-10-16', to: '2026-10-16', type: 'bank_debit' },
      { actor: asUser(viewer.userId), orgId: org.orgId },
    );
    const part2MisaRows = exportedDebits.filter((v) => v.sourceId === part2Done.body.voucherId).flatMap(cashRows);
    expect(part2MisaRows).toHaveLength(2);
    expect(part2MisaRows[0]!.line).toMatchObject({ account: '331', amount: '2401000' });
    expect(part2MisaRows[1]!.line).toMatchObject({ account: '515', amount: '49000', debitAccount: '331', creditAccount: '515' });

    // Fully settled: supplierPayment/payable excludes fxDocId so it cannot be double-paid.
    const payableAfterFull = await rpc('supplierPayment/payable', await tokenFor(owner), {});
    expect(payableAfterFull.status).toBe(200);
    expect((payableAfterFull.body.items as Array<{ purchaseDocumentId: string }>).some((i) => i.purchaseDocumentId === fxDocId)).toBe(false);

    // DB trigger check: an otherwise valid purchase_document_void fails specifically due to the active FX settlement.
    const revEntryId = randomUUID();
    await expect(
      admin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query(
            `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, source_revision, reverses_entry_id)
             VALUES ($1, $2, '2026-10-17', 'Probe reversal', 'reversal', $3, 1, $3)`,
            [org.orgId, revEntryId, fxInvEntryId],
          );
          await c.query(
            `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, memo)
             SELECT org_id, $2, line_no, account_code, credit, debit, party_id, memo
               FROM ludy_finance.journal_line WHERE org_id = $1 AND entry_id = $3`,
            [org.orgId, revEntryId, fxInvEntryId],
          );
          await c.query(
            `INSERT INTO ludy_finance.purchase_document_void (org_id, document_id, reversal_entry_id, reason, voided_by)
             VALUES ($1, $2, $3, 'Probe void', $4)`,
            [org.orgId, fxDocId, revEntryId, owner.userId],
          );
        } finally {
          await c.query('ROLLBACK');
        }
      }),
    ).rejects.toThrow(/while an unreversed FX settlement voucher references it/);

    // Reverse installment 2 and confirm USD 98 / 2,450,000 VND re-opens on openForeignInvoices and supplierPayment/payable.
    const revPart2 = await rpc('inbox/request', await tokenFor(member), {
      command: 'finance.journal.reverse',
      input: { entryId: part2Done.body.journalEntryId, entryDate: '2026-10-17', reason: 'Dao thanh toan dot 2' },
      idempotencyKey: randomUUID(),
    });
    expect(revPart2.status).toBe(200);
    expect((await approve(adminUser, String(revPart2.body.proposalId))).status).toBe(200);

    const reopened = await rpc('vouchers/openForeignInvoices', await tokenFor(viewer), { partyId: vendor.id, direction: 'purchase' });
    expect(reopened.status).toBe(200);
    expect(reopened.body).toEqual([
      expect.objectContaining({
        documentId: fxDocId,
        settledForeign: '100',
        settledBookVnd: '2500000',
        remainingForeign: '98',
        remainingBookVnd: '2450000',
      }),
    ]);

    // Installment 1 is still active on fxDocId, so supplierPayment/payable keeps it excluded until fully un-settled.
    const payableAfterReopen = await rpc('supplierPayment/payable', await tokenFor(owner), {});
    expect(payableAfterReopen.status).toBe(200);
    expect((payableAfterReopen.body.items as Array<{ purchaseDocumentId: string }>).some((i) => i.purchaseDocumentId === fxDocId)).toBe(false);

    // Backdating a new settlement to 2026-10-16 (before the 2026-10-17 reversal of installment 2) is rejected to prevent an overlapping window.
    const backdatedAfterReversal = await ask(member, {
      type: 'bank_debit',
      date: '2026-10-16',
      cashAccount: '1121',
      partyId: vendor.id,
      description: 'Backdated re-settlement before reversal date',
      lines: [{ account: '331', amount: '2499000', fxSettlement: { documentId: fxDocId, foreignAmount: '98', exchangeRate: '25500' } }],
    });
    expect(backdatedAfterReversal.status).toBe(409);
    expect(backdatedAfterReversal.body.code).toBe('FX_INVOICE_OVERSETTLED');

    // Live-revising (source_revision > 1) an FX settlement cash_voucher is refused by the DB trigger.
    await expect(
      admin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query(
            `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, source_revision)
             VALUES ($1, $2, '2026-10-18', 'Probe live revision', 'finance.cash_voucher', $3, 2)`,
            [org.orgId, randomUUID(), String(part1Done.body.voucherId)],
          );
        } finally {
          await c.query('ROLLBACK');
        }
      }),
    ).rejects.toThrow(/cannot be live-revised/);

    // Coexisting non-FX 635 expense line on the same voucher as FX loss passes the deferred entry trigger cleanly.
    const coexisting = await ask(member, {
      type: 'bank_debit',
      date: '2026-10-18',
      cashAccount: '1121',
      partyId: vendor.id,
      description: 'Tra not 98 USD kem phi tai chinh khac tren 635',
      lines: [
        { account: '331', amount: '2499000', fxSettlement: { documentId: fxDocId, foreignAmount: '98', exchangeRate: '25500' } },
        { account: '635', amount: '15000', memo: 'Chi phi tai chinh khac' },
      ],
    });
    expect(coexisting.status, JSON.stringify(coexisting.body)).toBe(200);
    expect((await approve(adminUser, String(coexisting.body.proposalId))).status).toBe(200);
  });

  it('refuses finance.voucher.prepare fast with 409 PERIOD_LOCKED on locked dates (#8547)', async () => {
    await runtime.execute(
      'finance.period.lock',
      { month: '2026-01' },
      { actor: { type: 'user', userId: owner.userId, aal: 'aal2', sessionId: owner.session, mfaAt: Math.floor(Date.now() / 1000) }, orgId: org.orgId },
    );

    const onLockedMonth = await ask(member, payment('1000', { date: '2026-01-15' }));
    expect(onLockedMonth.status).toBe(409);
    expect(onLockedMonth.body).toMatchObject({ code: 'PERIOD_LOCKED' });

    const onBoundary = await ask(member, payment('1000', { date: '2026-01-31' }));
    expect(onBoundary.status).toBe(409);
    expect(onBoundary.body).toMatchObject({ code: 'PERIOD_LOCKED' });

    // An unlocked date right after the lock boundary is still allowed.
    const afterLock = await ask(member, payment('1000', { date: '2026-02-01' }));
    expect(afterLock.status, JSON.stringify(afterLock.body)).toBe(200);
  });
});
