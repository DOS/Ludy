// SPDX-License-Identifier: AGPL-3.0-only
// What guards a bank statement line's counterparty account number (#2484, the test gaps of the review of #2483), on a real PostgreSQL 17, through the HTTP API: the database refuses
// an account that is not digits however the row gets there, the digits of an account never reach the audit trail, the activity feed or the outbox, a voucher that took the matcher's
// own suggestion teaches no `account` rule, and the keyed hash gives the same text another value as an `account` key than as a `text` key.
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
import { normalizeStatementAmount, type BankStatementRow } from '@ludy/kernel-contract';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { contextToken } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-bank-counterparty-account-2484';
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

const account = (name: string): Account => ({ subject: randomUUID(), email: `${name}@bank-counterparty-account-2484.test`, session: randomUUID() });
const suite = ADMIN ? describe : describe.skip;
suite('the counterparty account of a bank line (#2484)', () => {
  const dbName = `ludy_test_bank_counterparty_account_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let runtime: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();
  const owner = account('owner');
  const adminUser = account('admin');
  const member = account('member');
  let org = { slug: '', orgId: '' };
  const hoaBinh = randomUUID();
  const lineId: Record<string, string> = {};
  let ownerId = '';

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

  let rowNo = 1;
  const row = (date: string, moneyOut: string, reference: string, description: string, counterpartyAccount?: string): BankStatementRow => ({
    rowNo: rowNo++,
    date,
    description,
    moneyIn: normalizeStatementAmount(''),
    moneyOut: normalizeStatementAmount(moneyOut),
    balance: '',
    reference,
    ...(counterpartyAccount ? { counterpartyAccount } : {}),
  });
  const importLines = async (slug: string, who: Account, rows: BankStatementRow[], filename: string) =>
    rpc('bank/import', await tokenFor(who), { bankAccount: '1121', filename, rows, idempotencyKey: randomUUID() }, slug);
  const refresh = async () => {
    for (const r of await admin(async (c) => (await c.query<{ id: string; bank_ref: string }>('SELECT id, bank_ref FROM ludy_finance.bank_line WHERE bank_ref IS NOT NULL')).rows)) lineId[r.bank_ref] = r.id;
  };
  const suggestion = async (ref: string, slug = org.slug, who = member) => (await rpc('bank/lineVoucher', await tokenFor(who), { bankLineId: lineId[ref] }, slug)).body;
  // The voucher of a line, asked for by a member and approved by the admin (four-eyes), with the party chosen as given.
  async function matchByHand(ref: string, date: string, partyId: string, amount: string, matchedBy?: Record<string, unknown>) {
    const asked = await rpc('inbox/request', await tokenFor(member), {
      command: 'finance.voucher.record',
      input: { type: 'bank_debit', date, cashAccount: '1121', partyId, description: 'Trả tiền hàng', lines: [{ account: '331', amount }], bankLineId: lineId[ref], ...(matchedBy ? { matchedBy } : {}) },
      idempotencyKey: randomUUID(),
    });
    expect(asked.status).toBe(200);
    const approved = await rpc('inbox/approve', await tokenFor(adminUser, { mfa: true }), { id: asked.body.proposalId, revision: 1, idempotencyKey: randomUUID() });
    expect(approved.status).toBe(200);
    return approved.body as { voucherId: string; code: string; journalEntryId: string };
  }
  const rules = async () => admin(async (c) => (await c.query('SELECT * FROM ludy_finance.bank_party_rule ORDER BY created_at')).rows);

  async function join(who: Account, role: string, slug: string) {
    const invite = await rpc('org/invite', await tokenFor(owner, { mfa: true }), { email: who.email, role }, slug);
    expect(invite.status).toBe(200);
    expect((await rpc('invites/accept', await tokenFor(who), { token: String(invite.body?.acceptPath).split('#')[1] }, null)).status).toBe(200);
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
    appUrl = login('ludy_app', 'test-app-pw');
    pool = createPool({ connectionString: appUrl, max: 6 });
    db = createDb(pool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
    const config = loadConfig({ DATABASE_URL: appUrl, AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: ISSUER, AUTH_SESSION_CHECK: 'off', MIGRATIONS_DIR: MIGRATIONS, WEB_DIST: '/nonexistent' });
    app = createHttpApp({ config, runtime, store, authenticate: createAuthenticator(config, db), pool, aiEnabled: false });

    for (const who of [owner, adminUser, member]) expect((await rpc('me/get', await tokenFor(who), undefined, null)).status).toBe(200);
    ownerId = String((await rpc('me/get', await tokenFor(owner), undefined, null)).body?.userId);
    const created = await rpc('org/create', await tokenFor(owner), { name: 'Công ty Tài Khoản Đối Tác', idempotencyKey: randomUUID() }, null);
    org = { slug: String(created.body?.slug), orgId: String(created.body?.orgId) };
    await join(adminUser, 'admin', org.slug);
    await join(member, 'member', org.slug);
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, name, tax_code) VALUES ($1, $2, 'Công ty TNHH Thương mại Hòa Bình', '0312345670')`, [org.orgId, hoaBinh]);
    });
  }, 300_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('refuses a counterparty account that is not 6 to 20 digits however the row gets there, and takes one that is', async () => {
    expect((await importLines(org.slug, member, [row('05/11/2026', '100.000', 'CA1', 'CK CONG TY ABC XYZ', '0011223344')], 'sao-ke-guard.xlsx')).status).toBe(200);
    await refresh();
    // The same line written again by a database writer that skips the application: only the account differs.
    const copyLine = (ref: string, counterparty: string) =>
      admin((c) =>
        c.query(
          `INSERT INTO ludy_finance.bank_line
             SELECT (jsonb_populate_record(NULL::ludy_finance.bank_line,
               to_jsonb(b) || jsonb_build_object('id', gen_random_uuid(), 'position', 900, 'bank_ref', $2::text, 'dedupe_key', NULL, 'counterparty_account', $3::text))).*
             FROM ludy_finance.bank_line b WHERE b.org_id = $1 AND b.bank_ref = 'CA1'`,
          [org.orgId, ref, counterparty],
        ),
      );
    await expect(copyLine('CA-BAD-1', '12AB34')).rejects.toMatchObject({ code: '23514', constraint: 'bank_line_counterparty_account_digits' });
    await expect(copyLine('CA-BAD-2', '12345')).rejects.toMatchObject({ code: '23514', constraint: 'bank_line_counterparty_account_digits' });
    await expect(copyLine('CA-BAD-3', '123456789012345678901')).rejects.toMatchObject({ code: '23514', constraint: 'bank_line_counterparty_account_digits' });
    // The control: the same copy with a good account goes in, so the refusals above are the account's and nothing else's.
    await copyLine('CA-GOOD', '123456');
    expect(await admin(async (c) => (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_finance.bank_line WHERE org_id = $1 AND bank_ref LIKE 'CA-%'`, [org.orgId])).rows[0]?.n)).toBe(1);
  });

  it('never lets the digits of an account into the audit trail, the activity feed or the outbox, from the import to an approved voucher', async () => {
    const digits = '5566778899';
    expect((await importLines(org.slug, member, [row('06/11/2026', '250.000', 'CB1', 'CK CONG TY DELTA TRADE GD 11', digits)], 'sao-ke-payload.xlsx')).status).toBe(200);
    await refresh();
    const voucher = await matchByHand('CB1', '2026-11-06', hoaBinh, '250000', { kind: 'manual' });
    expect(voucher.voucherId).toBeTruthy();
    const count = (table: string) =>
      admin(async (c) => (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} t WHERE to_jsonb(t)::text LIKE $1`, [`%${digits}%`])).rows[0]?.n);
    // The search finds the digits where they belong (the line, as the books' evidence), so a zero below is a real absence.
    expect(await count('ludy_finance.bank_line')).toBe(1);
    expect(await count('ludy_kernel.audit_event')).toBe(0);
    expect(await count('ludy_kernel.activity')).toBe(0);
    expect(await count('ludy_kernel.outbox_event')).toBe(0);
  });

  it('teaches no account rule when the person took the matcher\'s own suggestion of a line that carries an account', async () => {
    expect((await importLines(org.slug, member, [row('07/11/2026', '300.000', 'CC1', 'CK MST 0312345670 TT CONG NO', '3344556677')], 'sao-ke-suggested.xlsx')).status).toBe(200);
    await refresh();
    expect((await suggestion('CC1')).suggested).toMatchObject({ party: { id: hoaBinh }, reason: 'tax_code' });
    const before = await rules();
    await matchByHand('CC1', '2026-11-07', hoaBinh, '300000', { kind: 'suggested', reason: 'tax_code' });
    const after = await rules();
    // No rule at all is written (the manual match of the test above taught a text rule and an `account` rule; no new one appears, and the tests run in order), and in particular none for this line's account.
    expect(after.length).toBe(before.length);
    expect(after.filter((r) => r.kind === 'account').length).toBe(before.filter((r) => r.kind === 'account').length);
  });

  it('keys an account rule and a text rule apart: the same string hashes to another value under each kind', async () => {
    const client = new pg.Client({ connectionString: appUrl });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [org.orgId, contextToken(ownerId, org.orgId)]);
      const { rows } = await client.query<{ t: string; a: string; again: string }>(
        `SELECT ludy_finance.bank_party_rule_hash('text', '1:0011223344') AS t, ludy_finance.bank_party_rule_hash('account', '1:0011223344') AS a, ludy_finance.bank_party_rule_hash('account', '1:0011223344') AS again`,
      );
      await client.query('ROLLBACK');
      expect(rows[0]?.t).toMatch(/^k1:[0-9a-f]{64}$/);
      expect(rows[0]?.a).toMatch(/^k1:[0-9a-f]{64}$/);
      expect(rows[0]?.t).not.toBe(rows[0]?.a);
      // A key is deterministic in its kind and org: the matcher finds the rule the learner wrote.
      expect(rows[0]?.again).toBe(rows[0]?.a);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      await client.end();
    }
  });
});
