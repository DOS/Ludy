// The org's chart of accounts (issue #319) on a real PostgreSQL 17, through the HTTP API where a user acts: sub-accounts
// under TT133 accounts (added, renamed, deactivated and reactivated by owners and admins), a vendor default that is a
// sub-account and the posting that uses it, and the rules that keep posted entries on their account: a sub-account is
// never deleted and its code never changes, a journal line names only an account of its own org, and a deactivated
// sub-account still reverses. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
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
import { extractAndPropose, financeCommands, financeQueries } from '@ludy/mod-finance';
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
const SECRET = 'test-only-jwt-secret-for-sub-accounts-0123456789';
const ISSUER = 'ludy-auth';
const SELLER = 'CÔNG TY TNHH DỊCH VỤ MẪU';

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

suite('chart of accounts: TT133 plus the org sub-accounts (#319)', () => {
  const dbName = `ludy_test_sub_accounts_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let runtime: Runtime;
  let workerPool: pg.Pool;
  let workerRuntime: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();
  let extract: ExtractClient;
  const owner: Account = { subject: randomUUID(), email: 'owner@sub-accounts.test', session: randomUUID(), userId: '' };
  const member: Account = { subject: randomUUID(), email: 'member@sub-accounts.test', session: randomUUID(), userId: '' };
  const other: Account = { subject: randomUUID(), email: 'other@sub-accounts.test', session: randomUUID(), userId: '' };
  let org = { slug: '', orgId: '' };
  let orgB = { slug: '', orgId: '' };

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

  // One statement as ludy_app in the given user's context of an org, rolled back.
  async function asApp<T>(userId: string, orgId: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: appUrl });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]);
      return await fn(client);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      await client.end();
    }
  }

  // The same, committed.
  async function commitAsApp<T>(userId: string, orgId: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: appUrl });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]);
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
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

  async function rpc(path: string, who: Account, input: unknown, slug: string | null = org.slug, options: { mfa?: boolean } = {}) {
    const response = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await tokenFor(who, options)}`, 'content-type': 'application/json', ...(slug ? { 'x-ludy-org': slug } : {}) },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const body = (await response.json().catch(() => null)) as ({ json?: unknown } & Record<string, unknown>) | null;
    return { status: response.status, body: (body && 'json' in body ? body.json : body) as any };
  }

  const invoice = (number: string) =>
    new TextEncoder().encode(FIXTURE.toString('utf8').replace('<SHDon>1234</SHDon>', `<SHDon>${number}</SHDon>`));

  // Uploads the fixture invoice under a new number and reads it into a proposal.
  async function propose(number: string) {
    const bytes = invoice(number);
    const sha256 = sha256Hex(bytes);
    const storageKey = fileKey(org.orgId, sha256);
    const generation = await store.put(storageKey, bytes);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      { filename: 'hd.xml', contentType: 'application/xml', sizeBytes: bytes.byteLength, sha256, storageKey, generation, source: 'upload' },
      { actor: asUser(owner.userId), orgId: org.orgId },
    );
    const proposal = await extractAndPropose({ runtime: workerRuntime, store, extractor: null, extract, today: () => '2026-10-13' }, org.orgId, fileId);
    return String(proposal.proposalId);
  }

  const detail = async (id: string) => (await rpc('inbox/get', owner, { id })).body as { revision: number; payload: { lines: Array<{ lineNo: number; account: string }> } };

  const approve = (id: string, revision: number) =>
    runtime.execute<{ documentId?: string; journalEntryId: string }>('kernel.proposal.approve', { acceptUnverifiedSignature: true, id, revision }, { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() });

  // Sets every line of a pending proposal to `account` (a new revision), then approves it.
  async function recordOn(id: string, account: string) {
    const before = await detail(id);
    const edited = await rpc('inbox/edit', owner, {
      id,
      revision: before.revision,
      lineAccounts: before.payload.lines.map((l) => ({ lineNo: l.lineNo, account })),
      idempotencyKey: randomUUID(),
    });
    expect(edited).toMatchObject({ status: 200, body: { changed: true } });
    return approve(id, Number(edited.body.revision));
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
    appUrl = login('ludy_app', 'test-app-pw');
    pool = createPool({ connectionString: appUrl, max: 4 });
    db = createDb(pool);
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 2 });
    const register = (target: Db, sessions = false) =>
      new Runtime(target, { manifests: TEST_MANIFESTS, ...(sessions ? { sessions: createSessionStatusSource('off'), stepUp: 'required' } : {}) }).register({
        commands: [...kernelCommands, ...financeCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
      });
    runtime = register(db, true);
    workerRuntime = register(createDb(workerPool));
    const config = loadConfig({ DATABASE_URL: appUrl, AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: ISSUER, AUTH_SESSION_CHECK: 'off', MIGRATIONS_DIR: MIGRATIONS, WEB_DIST: '/nonexistent' });
    app = createHttpApp({ config, runtime, store, authenticate: createAuthenticator(config, db), pool, aiEnabled: false });

    for (const who of [owner, member, other]) {
      const me = await rpc('me/get', who, undefined, null);
      expect(me.status).toBe(200);
      who.userId = String(me.body?.userId);
    }
    const created = await rpc('org/create', owner, { name: 'Công ty Tài khoản con', idempotencyKey: randomUUID() }, null);
    org = { slug: String(created.body?.slug), orgId: String(created.body?.orgId) };
    const createdB = await rpc('org/create', other, { name: 'Công ty Khác', idempotencyKey: randomUUID() }, null);
    orgB = { slug: String(createdB.body?.slug), orgId: String(createdB.body?.orgId) };
    // A member (no chart changes) through an invite; inviting is R3, so the owner holds a fresh second factor.
    const invite = await rpc('org/invite', owner, { email: member.email, role: 'member' }, org.slug, { mfa: true });
    expect(invite.status).toBe(200);
    expect((await rpc('invites/accept', member, { token: String(invite.body?.acceptPath).split('#')[1] }, null)).status).toBe(200);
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

  let documentEntry = '';

  it('adds sub-accounts under TT133 accounts and digit sub-accounts, which inherit the TT133 root', async () => {
    expect(await rpc('accounts/create', owner, { parentCode: '1121', code: '11211', name: 'Tài khoản thanh toán' })).toMatchObject({ status: 200, body: { code: '11211' } });
    expect(await rpc('accounts/create', owner, { parentCode: '11211', code: '11211.VCB', name: 'Vietcombank' })).toMatchObject({ status: 200 });
    expect(await rpc('accounts/create', owner, { parentCode: '6422', code: '6422.MKT', name: 'Marketing' })).toMatchObject({ status: 200 });
    // In org B, a sub-account org A cannot see or use.
    expect(await rpc('accounts/create', other, { parentCode: '6422', code: '64229', name: 'Chỉ của org B' }, orgB.slug)).toMatchObject({ status: 200 });

    const list = await rpc('accounts/list', member, undefined);
    expect(list.status).toBe(200);
    const byCode = new Map((list.body as Array<{ code: string }>).map((a) => [a.code, a]));
    expect(byCode.get('112')).toEqual({ code: '112', name: 'Tiền gửi ngân hàng', parentCode: null, rootCode: '112', active: true, custom: false });
    // The whole TT133 appendix is in the chart: 1121 is a TT133 account, so the org's accounts go under it.
    expect(byCode.get('1121')).toEqual({ code: '1121', name: 'Tiền Việt Nam', parentCode: '112', rootCode: '1121', active: true, custom: false });
    expect(byCode.get('11211')).toEqual({ code: '11211', name: 'Tài khoản thanh toán', parentCode: '1121', rootCode: '1121', active: true, custom: true });
    expect(byCode.get('11211.VCB')).toEqual({ code: '11211.VCB', name: 'Vietcombank', parentCode: '11211', rootCode: '1121', active: true, custom: true });
    expect(byCode.get('33311')).toMatchObject({ parentCode: '3331', custom: false });
    expect(byCode.has('64229')).toBe(false);
    // Ordered by code, so each sub-account follows its parent.
    const codes = (list.body as Array<{ code: string }>).map((a) => a.code);
    expect(codes.indexOf('1121')).toBeLessThan(codes.indexOf('11211'));
    expect(codes.indexOf('11211')).toBeLessThan(codes.indexOf('11211.VCB'));
  });

  it('refuses codes outside the rules, TT133 changes and members', async () => {
    const create = (input: Record<string, string>, who = owner) => rpc('accounts/create', who, input);
    expect(await create({ parentCode: '112', code: '1131', name: 'x' })).toMatchObject({ status: 422, body: { code: 'INVALID_SUB_ACCOUNT_CODE' } });
    expect(await create({ parentCode: '112', code: '112.vcb', name: 'x' })).toMatchObject({ status: 400 });
    expect(await create({ parentCode: '11211.VCB', code: '112111', name: 'x' })).toMatchObject({ status: 422, body: { code: 'PARENT_TAGGED' } });
    expect(await create({ parentCode: '112', code: '1121', name: 'x' })).toMatchObject({ status: 409, body: { code: 'ACCOUNT_CODE_TAKEN' } });
    // A digit code goes under the most detailed account it extends, at the database too.
    expect(await create({ parentCode: '133', code: '13321', name: 'x' })).toMatchObject({ status: 422, body: { code: 'PARENT_NOT_DEEPEST', data: { parentCode: '1332' } } });
    expect(await create({ parentCode: '1121', code: '112112', name: 'x' })).toMatchObject({ status: 422, body: { code: 'PARENT_NOT_DEEPEST', data: { parentCode: '11211' } } });
    await expect(
      admin((c) => c.query(`INSERT INTO ludy_finance.org_account (org_id, code, name, parent_code) VALUES ($1, '13321', 'x', '133')`, [org.orgId])),
    ).rejects.toThrow(/most detailed account/);
    expect(await create({ parentCode: '133', code: '1331', name: 'x' })).toMatchObject({ status: 409, body: { code: 'ACCOUNT_CODE_TAKEN' } });
    expect(await create({ parentCode: '6422', code: '6422.MKT', name: 'x' })).toMatchObject({ status: 409, body: { code: 'ACCOUNT_CODE_TAKEN' } });
    expect(await create({ parentCode: '999', code: '999.X', name: 'x' })).toMatchObject({ status: 422, body: { code: 'PARENT_NOT_FOUND' } });
    // Another org's sub-account is no parent here.
    expect(await create({ parentCode: '64229', code: '642291', name: 'x' })).toMatchObject({ status: 422, body: { code: 'PARENT_NOT_FOUND' } });
    expect(await create({ parentCode: '6422', code: '6422.BAD', name: 'x' }, member)).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
    expect(await rpc('accounts/update', owner, { code: '6422', name: 'Đổi tên' })).toMatchObject({ status: 422, body: { code: 'ACCOUNT_READ_ONLY' } });
    expect(await rpc('accounts/update', owner, { code: '64229', active: false })).toMatchObject({ status: 404, body: { code: 'ACCOUNT_NOT_FOUND' } });
    expect(await rpc('accounts/update', member, { code: '6422.MKT', name: 'x' })).toMatchObject({ status: 403 });
  });

  it('posts an approved invoice on a sub-account and makes it the vendor default the next invoice uses', async () => {
    const first = await propose('9001');
    const recorded = await recordOn(first, '6422.MKT');
    documentEntry = recorded.journalEntryId;
    const entry = await rpc('journal/get', member, { id: documentEntry });
    expect(entry.body.lines).toEqual(expect.arrayContaining([expect.objectContaining({ accountCode: '6422.MKT', accountName: 'Marketing' })]));
    const vendors = await rpc('parties/list', member, {});
    expect(vendors.body).toEqual([expect.objectContaining({ name: SELLER, defaultAccount: '6422.MKT' })]);

    // The next invoice of the vendor is proposed on its default, and approving it as proposed posts there.
    const second = await propose('9002');
    const proposed = await detail(second);
    expect(proposed.payload.lines.every((l) => l.account === '6422.MKT')).toBe(true);
    const posted = await approve(second, proposed.revision);
    const lines = await admin(async (c) =>
      (await c.query<{ account_code: string }>('SELECT DISTINCT account_code FROM ludy_finance.journal_line WHERE entry_id = $1 ORDER BY 1', [posted.journalEntryId])).rows,
    );
    expect(lines.map((l) => l.account_code)).toEqual(['1331', '331', '6422.MKT']);
  });

  it('rolls sub-accounts up in the ledger reports: trial balance, the parent general ledger and payables per vendor', async () => {
    // A payable on a sub-account of 331, for the vendor, in the same month as the invoices.
    expect(await rpc('accounts/create', owner, { parentCode: '331', code: '331.NCC', name: 'Phải trả nhà cung cấp dịch vụ' })).toMatchObject({ status: 200 });
    const [vendor] = (await rpc('parties/list', owner, {})).body as Array<{ id: string }>;
    await commitAsApp(owner.userId, org.orgId, (c) =>
      c.query(`SELECT ludy_finance.post_journal_entry('2026-09-20', 'Phí dịch vụ', 'test', $1::uuid, $2::jsonb)`, [
        randomUUID(),
        JSON.stringify([
          { line_no: 1, account_code: '6422.MKT', debit: '50000', credit: '0' },
          { line_no: 2, account_code: '331.NCC', debit: '0', credit: '50000', party_id: vendor?.id },
        ]),
      ]),
    );
    const sums = await admin(async (c) =>
      (await c.query<{ prefix: string; debit: string; credit: string }>(
        `SELECT p AS prefix, coalesce(sum(l.debit), 0)::text AS debit, coalesce(sum(l.credit), 0)::text AS credit
           FROM unnest(ARRAY['642', '6422', '6422.MKT', '331']) p
           LEFT JOIN ludy_finance.journal_line l ON l.org_id = $1 AND l.account_code LIKE p || '%'
           LEFT JOIN ludy_finance.journal_entry j ON j.org_id = l.org_id AND j.id = l.entry_id
          WHERE j.entry_date IS NULL OR j.entry_date BETWEEN '2026-09-01' AND '2026-09-30'
          GROUP BY p`,
        [org.orgId],
      )).rows,
    );
    const sum = (prefix: string) => sums.find((r) => r.prefix === prefix);
    const report = await runtime.query<{
      trialBalance: { rows: Array<{ accountCode: string; parentCode: string | null; level: number; debit: string; credit: string }>; balanced: boolean };
      payables: { rows: Array<{ partyId: string | null; increase: string; closing: string }> };
    }>('finance.ledger.period', { period: '2026-09' }, { actor: asUser(owner.userId), orgId: org.orgId });
    const row = (code: string) => report.trialBalance.rows.find((r) => r.accountCode === code);
    // The sub-account sits under 6422, under 642, and the parents count its lines.
    expect(row('6422.MKT')).toMatchObject({ parentCode: '6422', level: 2 });
    expect(row('331.NCC')).toMatchObject({ parentCode: '331', level: 1 });
    expect(Number(row('6422.MKT')?.debit)).toBe(Number(sum('6422.MKT')?.debit));
    expect(Number(row('6422')?.debit)).toBe(Number(sum('6422')?.debit));
    expect(Number(row('642')?.debit)).toBe(Number(sum('642')?.debit));
    expect(Number(row('331')?.credit)).toBe(Number(sum('331')?.credit));
    expect(report.trialBalance.rows.filter((r) => r.level === 0).map((r) => r.accountCode)).not.toContain('6422.MKT');
    expect(report.trialBalance.balanced).toBe(true);
    // The general ledger of 6422 lists the lines on its sub-account.
    const ledger = await runtime.query<{ lines: Array<{ accountCode: string }> }>(
      'finance.ledger.account',
      { period: '2026-09', accountCode: '6422' },
      { actor: asUser(owner.userId), orgId: org.orgId },
    );
    expect(ledger.lines.length).toBeGreaterThan(0);
    expect(ledger.lines.every((l) => l.accountCode.startsWith('6422'))).toBe(true);
    expect(ledger.lines.some((l) => l.accountCode === '6422.MKT')).toBe(true);
    // Payables per vendor include the 331 sub-account: the vendor owes the two invoices plus the fee.
    const payable = report.payables.rows.find((r) => r.partyId === vendor?.id);
    expect(Number(payable?.increase)).toBe(Number(sum('331')?.credit));
  });

  it('sets a vendor default by hand, only to an account of the org that is in use', async () => {
    const [vendor] = (await rpc('parties/list', owner, {})).body as Array<{ id: string }>;
    const partyId = String(vendor?.id);
    expect(await rpc('parties/setDefaultAccount', member, { partyId, accountCode: '11211.VCB' })).toMatchObject({ status: 403 });
    expect(await rpc('parties/setDefaultAccount', owner, { partyId, accountCode: '64229' })).toMatchObject({ status: 422, body: { code: 'UNKNOWN_ACCOUNT' } });
    expect(await rpc('parties/setDefaultAccount', owner, { partyId, accountCode: '11211.VCB' })).toEqual({ status: 200, body: { partyId, accountCode: '11211.VCB' } });
    expect(await rpc('parties/setDefaultAccount', owner, { partyId, accountCode: '6422.MKT' })).toEqual({ status: 200, body: { partyId, accountCode: '6422.MKT' } });
    const audit = await admin(async (c) =>
      (await c.query<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.vendor.set_default_account' AND outcome = 'ok' ORDER BY occurred_at, id`,
        [org.orgId],
      )).rows,
    );
    expect(audit.map((a) => [a.detail.previous, a.detail.accountCode])).toEqual([
      ['6422.MKT', '11211.VCB'],
      ['11211.VCB', '6422.MKT'],
    ]);
  });

  type RpcResult = Awaited<ReturnType<typeof rpc>>;
  type TrackedRpc = { ok: true; value: RpcResult } | { ok: false; error: unknown };
  interface LockActivityRow {
    pid: number;
    state: string | null;
    wait_event_type: string | null;
    wait_event: string | null;
    blockers: number[] | null;
    query: string | null;
  }

  // Holds `hold` open in a transaction on `locker` until `expectedWaiters` ludy_app backends block on a lock, then
  // commits `locker` and returns the RPC responses. Polling pg_stat_activity runs on a separate autocommit `observer`
  // connection because querying pg_stat_activity inside `locker`'s open transaction freezes PostgreSQL's
  // transaction-scoped backend status snapshot and hides newly spawned or newly blocked waiters (#12431).
  async function runLockedRace(options: {
    hold: string;
    params: unknown[];
    calls: () => Array<Promise<RpcResult>>;
    expectedWaiters: number;
    timeoutMs?: number;
  }): Promise<RpcResult[]> {
    const { hold, params, calls, expectedWaiters, timeoutMs = 8_000 } = options;
    const locker = new pg.Client({ connectionString: adminUrl });
    const observer = new pg.Client({ connectionString: adminUrl });
    let lockerConnected = false;
    let observerConnected = false;
    let inTransaction = false;
    let pending: Promise<TrackedRpc[]> | null = null;
    try {
      await locker.connect();
      lockerConnected = true;
      await observer.connect();
      observerConnected = true;

      await locker.query('BEGIN');
      inTransaction = true;
      const { rows: pidRows } = await locker.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid');
      const lockerPid = pidRows[0]?.pid ?? 0;
      await locker.query(hold, params);

      const started = calls();
      const settled: Array<TrackedRpc | undefined> = started.map(() => undefined);
      let settledCount = 0;
      pending = Promise.all(
        started.map((promise, index) =>
          promise.then(
            (value): TrackedRpc => {
              const entry: TrackedRpc = { ok: true, value };
              settled[index] = entry;
              settledCount += 1;
              return entry;
            },
            (error: unknown): TrackedRpc => {
              const entry: TrackedRpc = { ok: false, error };
              settled[index] = entry;
              settledCount += 1;
              return entry;
            },
          ),
        ),
      );

      const deadline = Date.now() + timeoutMs;
      let waiting = 0;
      while (waiting < expectedWaiters && settledCount === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        const { rows } = await observer.query<{ n: number }>(
          `SELECT count(*)::int AS n
             FROM pg_catalog.pg_stat_activity
            WHERE datname = pg_catalog.current_database()
              AND usename = 'ludy_app'
              AND pid <> $1
              AND wait_event_type = 'Lock'`,
          [lockerPid],
        );
        waiting = rows[0]?.n ?? 0;
      }

      if (waiting < expectedWaiters) {
        const { rows: activity } = await observer.query<LockActivityRow>(
          `SELECT pid, state, wait_event_type, wait_event,
                  pg_catalog.pg_blocking_pids(pid) AS blockers,
                  left(query, 200) AS query
             FROM pg_catalog.pg_stat_activity
            WHERE datname = pg_catalog.current_database()
              AND usename = 'ludy_app'
            ORDER BY pid`,
        );
        const settledSummary = settled
          .map((entry, index) => {
            if (!entry) return `#${index}:pending`;
            if (entry.ok) return `#${index}:http-${entry.value.status}`;
            return `#${index}:rejected(${entry.error instanceof Error ? entry.error.message : String(entry.error)})`;
          })
          .join(', ');
        const reason = settledCount > 0 ? 'settled early before blocking' : `timed out after ${timeoutMs}ms`;
        throw new Error(
          `vendor default race ${reason}: expected ${expectedWaiters} lock waiters, saw ${waiting} (locker pid ${lockerPid}; calls: ${settledSummary}; ludy_app activity: ${JSON.stringify(activity)})`,
        );
      }

      await locker.query('COMMIT');
      inTransaction = false;
      const results = await pending;
      pending = null;
      return results.map((entry) => {
        if (!entry.ok) throw entry.error;
        return entry.value;
      });
    } finally {
      if (inTransaction) {
        await locker.query('ROLLBACK').catch(() => {});
      }
      if (lockerConnected) {
        await locker.end().catch(() => {});
      }
      if (observerConnected) {
        await observer.end().catch(() => {});
      }
      // Drain any still-running RPC calls after releasing the lock so no query leaks into the next test.
      if (pending) {
        await pending.catch(() => {});
      }
    }
  }

  it('records the default each change replaced when two changes for one vendor race (#368)', async () => {
    const [vendor] = (await rpc('parties/list', owner, {})).body as Array<{ id: string }>;
    const partyId = String(vendor?.id);
    const audits = async () =>
      admin(async (c) =>
        (await c.query<{ id: string; detail: { previous: string | null; accountCode: string | null } }>(
          `SELECT id, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.vendor.set_default_account' AND outcome = 'ok' ORDER BY occurred_at, id`,
          [org.orgId],
        )).rows,
      );
    const race = async (hold: string, params: unknown[]) => {
      const seen = new Set((await audits()).map((r) => r.id));
      const responses = await runLockedRace({
        hold,
        params,
        calls: () => [
          rpc('parties/setDefaultAccount', owner, { partyId, accountCode: '11211.VCB' }),
          rpc('parties/setDefaultAccount', owner, { partyId, accountCode: '6421' }),
        ],
        expectedWaiters: 2,
      });
      expect(responses.map((r) => r.status)).toEqual([200, 200]);
      return (await audits()).filter((r) => !seen.has(r.id)).map((r) => r.detail);
    };
    // The second change to run must name the first one's account as the one it replaced, never the default both saw
    // before either ran. (Audit rows carry their transaction's start time, which does not tell which ran first.)
    const chained = (rows: Array<{ previous: string | null; accountCode: string | null }>, start: string) => {
      expect(rows).toHaveLength(2);
      const first = rows.find((r) => r.previous === start);
      const second = rows.find((r) => r !== first);
      expect(first).toBeDefined();
      expect(second?.previous).toBe(first?.accountCode);
    };

    try {
      for (let round = 0; round < 5; round += 1) {
        if (round > 0) {
          expect(await rpc('parties/setDefaultAccount', owner, { partyId, accountCode: '6422.MKT' })).toMatchObject({ status: 200 });
        }
        // A default exists (6422.MKT): both changes wait for its row.
        chained(await race(`SELECT 1 FROM ludy_finance.vendor_account_rule WHERE org_id = $1 AND party_id = $2 FOR UPDATE`, [org.orgId, partyId]), '6422.MKT');

        // No default yet: both changes find no row, and their inserts wait for one being written (here 6422.MKT).
        await admin((c) => c.query(`DELETE FROM ludy_finance.vendor_account_rule WHERE org_id = $1 AND party_id = $2`, [org.orgId, partyId]));
        chained(
          await race(`INSERT INTO ludy_finance.vendor_account_rule (org_id, party_id, debit_account) VALUES ($1, $2, '6422.MKT')`, [org.orgId, partyId]),
          '6422.MKT',
        );
      }
    } finally {
      // Back to the default the next tests expect.
      expect(await rpc('parties/setDefaultAccount', owner, { partyId, accountCode: '6422.MKT' })).toMatchObject({ status: 200 });
    }
  });

  it('releases its lock and fails fast when a race stalls instead of leaking to later tests (#12431)', async () => {
    const [vendor] = (await rpc('parties/list', owner, {})).body as Array<{ id: string }>;
    const partyId = String(vendor?.id);
    // Hold the row lock and launch only one waiter while expecting two: the bounded wait loop must fail fast with
    // diagnostics, roll back locker, and drain the in-flight RPC so the row lock is released immediately.
    await expect(
      runLockedRace({
        hold: `SELECT 1 FROM ludy_finance.vendor_account_rule WHERE org_id = $1 AND party_id = $2 FOR UPDATE`,
        params: [org.orgId, partyId],
        calls: () => [rpc('parties/setDefaultAccount', owner, { partyId, accountCode: '6422.MKT' })],
        expectedWaiters: 2,
        timeoutMs: 500,
      }),
    ).rejects.toThrow(/vendor default race timed out after 500ms: expected 2 lock waiters, saw [01] \(locker pid \d+/);

    // Prove the row lock is completely gone right away (NOWAIT fails with 55P03 if any transaction still holds it).
    const unlocked = await admin(async (c) => {
      await c.query('BEGIN');
      try {
        const { rows } = await c.query<{ debit_account: string }>(
          `SELECT debit_account FROM ludy_finance.vendor_account_rule WHERE org_id = $1 AND party_id = $2 FOR UPDATE NOWAIT`,
          [org.orgId, partyId],
        );
        return rows[0]?.debit_account ?? null;
      } finally {
        await c.query('ROLLBACK').catch(() => {});
      }
    });
    expect(unlocked).toBe('6422.MKT');
  });

  it('keeps a vendor default and a parent with active sub-accounts in use, and says why', async () => {
    const refused = await rpc('accounts/update', owner, { code: '6422.MKT', active: false });
    expect(refused).toMatchObject({ status: 409, body: { code: 'ACCOUNT_IS_VENDOR_DEFAULT', data: { count: 1 } } });
    expect(String(refused.body.message)).toContain(SELLER);
    expect(await rpc('accounts/update', owner, { code: '11211', active: false })).toMatchObject({ status: 409, body: { code: 'ACCOUNT_HAS_SUB_ACCOUNTS' } });
    // The database refuses the same, whoever writes.
    await expect(admin((c) => c.query(`UPDATE ludy_finance.org_account SET active = false WHERE org_id = $1 AND code = '6422.MKT'`, [org.orgId]))).rejects.toThrow(
      /default account of a vendor/,
    );
  });

  it('deactivates and renames without touching posted entries, refuses new postings, and still reverses', async () => {
    const [vendor] = (await rpc('parties/list', owner, {})).body as Array<{ id: string }>;
    expect((await rpc('parties/setDefaultAccount', owner, { partyId: vendor?.id, accountCode: '6422' })).status).toBe(200);
    // The approvals above taught the vendor's line rules (#1399), which come before its default: remove them, so the
    // next invoice is proposed on the default.
    for (const rule of (await rpc('accountRules/list', owner, undefined)).body as Array<{ id: string }>) {
      expect((await rpc('accountRules/remove', owner, { id: rule.id })).status).toBe(200);
    }
    // A proposal edited onto the sub-account while it was in use.
    const pending = await propose('9003');
    const edited = await rpc('inbox/edit', owner, { id: pending, revision: 1, lineAccounts: [{ lineNo: 1, account: '6422.MKT' }], idempotencyKey: randomUUID() });
    expect(edited).toMatchObject({ status: 200, body: { revision: 2, changed: true } });
    expect(await rpc('accounts/update', owner, { code: '6422.MKT', name: 'Quảng cáo', active: false })).toEqual({
      status: 200,
      body: { code: '6422.MKT', name: 'Quảng cáo', active: false },
    });
    // The posted line keeps its code; the journal shows the account's current name.
    const entry = await rpc('journal/get', owner, { id: documentEntry });
    expect(entry.body.lines).toEqual(expect.arrayContaining([expect.objectContaining({ accountCode: '6422.MKT', accountName: 'Quảng cáo' })]));
    // Listed as inactive; not usable for a new posting, a revision or a vendor default.
    const list = (await rpc('accounts/list', owner, undefined)).body as Array<{ code: string; active: boolean }>;
    expect(list.find((a) => a.code === '6422.MKT')).toMatchObject({ active: false });
    await expect(approve(pending, 2)).rejects.toMatchObject({ code: 'ACCOUNT_INACTIVE', status: 422 });
    const edit = await rpc('inbox/edit', owner, { id: pending, revision: 2, lineAccounts: [{ lineNo: 2, account: '6422.MKT' }], idempotencyKey: randomUUID() });
    expect(edit).toMatchObject({ status: 422, body: { code: 'ACCOUNT_INACTIVE' } });
    expect(await rpc('parties/setDefaultAccount', owner, { partyId: vendor?.id, accountCode: '6422.MKT' })).toMatchObject({ status: 422, body: { code: 'ACCOUNT_INACTIVE' } });
    await expect(
      asApp(owner.userId, org.orgId, (c) =>
        c.query(`INSERT INTO ludy_finance.vendor_account_rule (org_id, party_id, debit_account) VALUES ($1, $2, '6422.MKT')
                 ON CONFLICT (org_id, party_id) DO UPDATE SET debit_account = excluded.debit_account`, [org.orgId, vendor?.id]),
      ),
    ).rejects.toMatchObject({ code: '23503' });

    // A reversal mirrors the entry's lines, inactive sub-account included.
    const asked = await rpc('inbox/request', owner, {
      command: 'finance.journal.reverse',
      input: { entryId: documentEntry, entryDate: '2026-10-15', reason: 'Ghi nhầm' },
      idempotencyKey: randomUUID(),
    });
    expect(asked.status).toBe(200);
    const reversal = await approve(String(asked.body.proposalId), 1);
    const mirrored = await admin(async (c) =>
      (await c.query<{ account_code: string }>(`SELECT account_code FROM ludy_finance.journal_line WHERE entry_id = $1 AND account_code LIKE '6422.%'`, [reversal.journalEntryId])).rows,
    );
    expect(mirrored.length).toBeGreaterThan(0);

    // Reactivating brings it back; a sub-account under an inactive parent waits for the parent.
    expect(await rpc('accounts/update', owner, { code: '11211.VCB', active: false })).toMatchObject({ status: 200 });
    expect(await rpc('accounts/update', owner, { code: '11211', active: false })).toMatchObject({ status: 200 });
    expect(await rpc('accounts/update', owner, { code: '11211.VCB', active: true })).toMatchObject({ status: 409, body: { code: 'PARENT_INACTIVE' } });
    // No new sub-account goes under an inactive one, at the database either.
    expect(await rpc('accounts/create', owner, { parentCode: '11211', code: '11211.ACB', name: 'x' })).toMatchObject({ status: 422, body: { code: 'PARENT_INACTIVE' } });
    await expect(
      admin((c) => c.query(`INSERT INTO ludy_finance.org_account (org_id, code, name, parent_code) VALUES ($1, '11211.ACB', 'x', '11211')`, [org.orgId])),
    ).rejects.toThrow(/active sub-account/);
    expect(await rpc('accounts/update', owner, { code: '6422.MKT', active: true })).toMatchObject({ status: 200, body: { active: true } });

    const audit = await admin(async (c) =>
      (await c.query<{ command: string; n: number }>(
        `SELECT command, count(*)::int AS n FROM ludy_kernel.audit_event WHERE org_id = $1 AND command LIKE 'finance.account.%' AND outcome = 'ok' GROUP BY 1 ORDER BY 1`,
        [org.orgId],
      )).rows,
    );
    expect(audit).toEqual([
      { command: 'finance.account.create', n: 4 },
      { command: 'finance.account.update', n: 4 },
    ]);
  });

  it('imports opening balances onto active sub-accounts only (#320)', async () => {
    expect(await rpc('accounts/create', owner, { parentCode: '1121', code: '1121.ACB', name: 'ACB' })).toMatchObject({ status: 200 });
    const input = (code: string) => ({
      asOf: '2026-08-31',
      rows: [
        { rowNo: 2, accountCode: code, accountName: '', debit: '1000000', credit: '' },
        { rowNo: 3, accountCode: '4111', accountName: '', debit: '', credit: '1000000' },
      ],
    });
    const preview = (code: string) =>
      runtime.query<{ ok: boolean; rows: Array<{ accountCode: string; accountName: string; errors: string[] }> }>('finance.opening_balance.preview', input(code), {
        actor: asUser(owner.userId),
        orgId: org.orgId,
      });
    // 11211.VCB was deactivated above; 64229 is org B's.
    expect((await preview('11211.VCB')).rows[0]).toMatchObject({ errors: ['ACCOUNT_INACTIVE'] });
    expect((await preview('64229')).rows[0]).toMatchObject({ errors: ['ACCOUNT_UNKNOWN'] });
    const ok = await preview('1121.ACB');
    expect(ok.ok).toBe(true);
    expect(ok.rows[0]).toMatchObject({ accountCode: '1121.ACB', accountName: 'ACB', errors: [] });
    const posted = await runtime.execute<{ journalEntryId: string }>('finance.opening_balance.post', input('1121.ACB'), {
      actor: asMfa(owner.userId),
      orgId: org.orgId,
      idempotencyKey: randomUUID(),
    });
    const lines = await admin(async (c) =>
      (await c.query<{ account_code: string }>('SELECT account_code FROM ludy_finance.journal_line WHERE entry_id = $1 ORDER BY line_no', [posted.journalEntryId])).rows,
    );
    expect(lines.map((l) => l.account_code)).toEqual(['1121.ACB', '4111']);
  });

  it('never deletes a sub-account or changes its code, and keeps the TT133 codes', async () => {
    await expect(asApp(owner.userId, org.orgId, (c) => c.query(`DELETE FROM ludy_finance.org_account WHERE code = '6422.MKT'`))).rejects.toThrow(/permission denied/);
    await expect(asApp(owner.userId, org.orgId, (c) => c.query(`UPDATE ludy_finance.org_account SET code = '6422.ADS' WHERE code = '6422.MKT'`))).rejects.toThrow(
      /permission denied/,
    );
    // Not even the owner of the table.
    await expect(admin((c) => c.query(`DELETE FROM ludy_finance.org_account WHERE org_id = $1`, [org.orgId]))).rejects.toThrow(/never deleted/);
    await expect(admin((c) => c.query(`UPDATE ludy_finance.org_account SET code = '6422.ADS' WHERE code = '6422.MKT'`))).rejects.toThrow(/only its name/);
    await expect(admin((c) => c.query(`TRUNCATE ludy_finance.org_account CASCADE`))).rejects.toThrow(/never deleted/);
    await expect(admin((c) => c.query(`DELETE FROM ludy_finance.account WHERE code = '811'`))).rejects.toThrow(/never deleted or changed/);
    await expect(admin((c) => c.query(`UPDATE ludy_finance.account SET code = '8111' WHERE code = '811'`))).rejects.toThrow(/never deleted or changed/);
    // A TT133 code that an org already uses for a sub-account cannot be added to the global chart.
    await expect(admin((c) => c.query(`INSERT INTO ludy_finance.account (code, name, parent_code) VALUES ('11211', 'Tài khoản thanh toán', '1121')`))).rejects.toThrow(
      /already a sub-account/,
    );
    expect(await admin(async (c) => (await c.query(`UPDATE ludy_finance.account SET name = name WHERE code = '811'`)).rowCount)).toBe(1);
  });

  it('posts only on accounts of the org: another org sub-account or an unknown code is a foreign key error', async () => {
    const post = (account: string) =>
      asApp(owner.userId, org.orgId, (c) =>
        c.query(`SELECT ludy_finance.post_journal_entry('2026-10-01', 'x', 'test', $1::uuid, $2::jsonb)`, [
          randomUUID(),
          JSON.stringify([
            { line_no: 1, account_code: account, debit: '100', credit: '0' },
            { line_no: 2, account_code: '331', debit: '0', credit: '100' },
          ]),
        ]),
      );
    await expect(post('64229')).rejects.toMatchObject({ code: '23503', message: expect.stringMatching(/foreign key/) });
    await expect(post('6429')).rejects.toMatchObject({ code: '23503' });
    expect((await post('11211.VCB')).rowCount).toBe(1);
    // Purchase lines are held to the same rule.
    await expect(
      asApp(owner.userId, org.orgId, async (c) => {
        const { rows } = await c.query<{ id: string }>(`SELECT id FROM ludy_finance.purchase_document LIMIT 1`);
        return c.query(
          `INSERT INTO ludy_finance.purchase_line (org_id, document_id, line_no, description, amount, debit_account) VALUES ($1, $2, 99, 'x', 1, '64229')`,
          [org.orgId, rows[0]?.id],
        );
      }),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('scopes finance.vendor.set_default_account to the active legal entity books regime (TT133, TT99, Global; #12850)', async () => {
    const setupRegimeOrg = async (name: string) => {
      const created = await rpc('org/create', owner, { name, idempotencyKey: randomUUID() }, null);
      expect(created.status).toBe(200);
      const slug = String(created.body?.slug);
      const orgId = String(created.body?.orgId);
      const partyId = randomUUID();
      const entityId = await admin(async (c) => {
        const le = (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]!.id;
        await c.query(`INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', 'Regime Vendor')`, [orgId, partyId]);
        return le;
      });
      return { slug, orgId, partyId, entityId };
    };

    // TT99 active entity accepts TT99-only codes (6427, 641) and rejects Global-only code (6100).
    const tt99 = await setupRegimeOrg('Công ty TT99 Vendor');
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from)
         VALUES ($1, $2, 'tt99', '2026.1', '2026-01-01')`,
        [tt99.orgId, tt99.entityId],
      ),
    );
    expect(await rpc('parties/setDefaultAccount', owner, { partyId: tt99.partyId, accountCode: '6427', legalEntityId: tt99.entityId }, tt99.slug)).toEqual({
      status: 200,
      body: { partyId: tt99.partyId, accountCode: '6427' },
    });
    expect(await rpc('parties/setDefaultAccount', owner, { partyId: tt99.partyId, accountCode: '641', legalEntityId: tt99.entityId }, tt99.slug)).toEqual({
      status: 200,
      body: { partyId: tt99.partyId, accountCode: '641' },
    });
    expect(await rpc('parties/setDefaultAccount', owner, { partyId: tt99.partyId, accountCode: '6100', legalEntityId: tt99.entityId }, tt99.slug)).toMatchObject({
      status: 422,
      body: { code: 'UNKNOWN_ACCOUNT', data: { regime: 'tt99' } },
    });

    // Global (us_gaap) active entity accepts 4-digit US GAAP codes (6100, 6200) and rejects TT133-only code (6422).
    const us = await setupRegimeOrg('US GAAP Vendor Co');
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from)
         VALUES ($1, $2, 'us_gaap', '2026.1', '2026-01-01')`,
        [us.orgId, us.entityId],
      ),
    );
    expect(await rpc('parties/setDefaultAccount', owner, { partyId: us.partyId, accountCode: '6100', legalEntityId: us.entityId }, us.slug)).toEqual({
      status: 200,
      body: { partyId: us.partyId, accountCode: '6100' },
    });
    expect(await rpc('parties/setDefaultAccount', owner, { partyId: us.partyId, accountCode: '6200' }, us.slug)).toEqual({
      status: 200,
      body: { partyId: us.partyId, accountCode: '6200' },
    });
    expect(await rpc('parties/setDefaultAccount', owner, { partyId: us.partyId, accountCode: '6422', legalEntityId: us.entityId }, us.slug)).toMatchObject({
      status: 422,
      body: { code: 'UNKNOWN_ACCOUNT', data: { regime: 'us_gaap' } },
    });

    // Future-dated TT99 switch stays on TT133 today: rejects TT99-only 6427 and accepts TT133 6422.
    const future = await setupRegimeOrg('Công ty TT99 Future');
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from)
         VALUES ($1, $2, 'tt99', '2026.1', '2040-01-01')`,
        [future.orgId, future.entityId],
      ),
    );
    expect(await rpc('parties/setDefaultAccount', owner, { partyId: future.partyId, accountCode: '6427', legalEntityId: future.entityId }, future.slug)).toMatchObject({
      status: 422,
      body: { code: 'UNKNOWN_ACCOUNT' },
    });
    expect(await rpc('parties/setDefaultAccount', owner, { partyId: future.partyId, accountCode: '6422', legalEntityId: future.entityId }, future.slug)).toEqual({
      status: 200,
      body: { partyId: future.partyId, accountCode: '6422' },
    });
    // Direct DB insert of TT99-only code is refused while TT99 switch is still future-dated.
    await expect(
      asApp(owner.userId, future.orgId, (c) =>
        c.query(
          `INSERT INTO ludy_finance.vendor_account_rule (org_id, party_id, debit_account) VALUES ($1, $2, '6427')
           ON CONFLICT (org_id, party_id) DO UPDATE SET debit_account = excluded.debit_account`,
          [future.orgId, future.partyId],
        ),
      ),
    ).rejects.toMatchObject({ code: '23503' });

    // Cross-org legalEntityId is rejected even when clearing (accountCode: null).
    expect(await rpc('parties/setDefaultAccount', owner, { partyId: tt99.partyId, accountCode: null, legalEntityId: us.entityId }, tt99.slug)).toMatchObject({
      status: 403,
      body: { code: 'LEGAL_ENTITY_NOT_ALLOWED' },
    });

    // Mixed-regime single org (default TT133 + active TT99 branch): setting TT99-only 6427 succeeds for the
    // TT99 branch and fails for the TT133 entity even when 6427 is already stored as the vendor's default.
    const mixed = await setupRegimeOrg('Công ty Mixed Regime');
    const tt99Branch = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, 'Chi nhánh TT99', 'company', $3)`,
        [mixed.orgId, tt99Branch, owner.userId],
      );
      await c.query(
        `INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from)
         VALUES ($1, $2, 'tt99', '2026.1', '2026-01-01')`,
        [mixed.orgId, tt99Branch],
      );
    });
    expect(await rpc('parties/setDefaultAccount', owner, { partyId: mixed.partyId, accountCode: '6427', legalEntityId: tt99Branch }, mixed.slug)).toEqual({
      status: 200,
      body: { partyId: mixed.partyId, accountCode: '6427' },
    });
    expect(await rpc('parties/setDefaultAccount', owner, { partyId: mixed.partyId, accountCode: '6427', legalEntityId: mixed.entityId }, mixed.slug)).toMatchObject({
      status: 422,
      body: { code: 'UNKNOWN_ACCOUNT' },
    });
  });
});
