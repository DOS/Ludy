// SPDX-License-Identifier: AGPL-3.0-only
// The org's own account numbers and the learned bank rules (#2484, item 2 of the review of #2483), on a real PostgreSQL 17, through the HTTP API: a rule learned for a counterparty
// number that is recorded afterwards in Settings as one of the org's own accounts stops matching, the number of another party keeps matching, and the words of the line (a `text`
// rule) still apply. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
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
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-bank-own-number-2484';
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

const account = (name: string): Account => ({ subject: randomUUID(), email: `${name}@bank-own-number-2484.test`, session: randomUUID() });
const suite = ADMIN ? describe : describe.skip;
suite('the org\'s own account numbers and the learned bank rules (#2484)', () => {
  const dbName = `ludy_test_bank_own_number_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  const alpha = randomUUID();
  const beta = randomUUID();
  const lineId: Record<string, string> = {};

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
    const created = await rpc('org/create', await tokenFor(owner), { name: 'Công ty Số Của Mình', idempotencyKey: randomUUID() }, null);
    org = { slug: String(created.body?.slug), orgId: String(created.body?.orgId) };
    await join(adminUser, 'admin', org.slug);
    await join(member, 'member', org.slug);
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, name) VALUES ($1, $2, 'Công ty Alpha Trade'), ($1, $3, 'Công ty Beta Trade')`, [org.orgId, alpha, beta]);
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

  it('stops matching a rule learned for a number that is recorded afterwards as the org\'s own, and keeps matching the number of another party', async () => {
    const own = '7788991122';
    const other = '5566332212';
    // The words say nothing (every token has a digit, so no `text` key): only the account number is the same.
    expect(
      (
        await importLines(
          org.slug,
          member,
          [
            row('05/11/2026', '700.000', 'OW1', 'FT26305001', own),
            row('06/11/2026', '710.000', 'OW2', 'FT26306002', own),
            row('07/11/2026', '800.000', 'OT1', 'FT26307003', other),
            row('08/11/2026', '810.000', 'OT2', 'FT26308004', other),
          ],
          'sao-ke-own-number.xlsx',
        )
      ).status,
    ).toBe(200);
    await refresh();
    await matchByHand('OW1', '2026-11-05', alpha, '700000', { kind: 'manual' });
    await matchByHand('OT1', '2026-11-07', beta, '800000', { kind: 'manual' });
    expect((await rules()).filter((r) => r.kind === 'account').length).toBe(2);
    // Before the number is the org's own, both numbers are the other side's: each line is suggested to the party it was matched to.
    expect((await suggestion('OW2', org.slug, owner)).suggested).toMatchObject({ party: { id: alpha }, reason: 'account' });
    expect((await suggestion('OT2', org.slug, owner)).suggested).toMatchObject({ party: { id: beta }, reason: 'account' });
    // Batched path (learnedPartiesBatch via finance.bank.match_groups) matches single-row behavior before recording own number (#8357).
    const batchBefore = await rpc('bank/matchGroups', await tokenFor(owner), { bankAccount: '1121', period: '2026-11' });
    expect(batchBefore.status).toBe(200);
    const itemsBefore = [...(batchBefore.body.clean as any[]), ...(batchBefore.body.look as any[])];
    expect(itemsBefore.map((item) => ({ id: item.line.id, partyId: item.suggested?.party?.id, reason: item.suggested?.reason }))).toEqual(
      expect.arrayContaining([
        { id: lineId.OW2, partyId: alpha, reason: 'account' },
        { id: lineId.OT2, partyId: beta, reason: 'account' },
      ]),
    );
    // The owner records the first number as an account of the org's own (Settings).
    expect((await rpc('bankAccountNumbers/set', await tokenFor(owner, { mfa: true }), { bankAccount: '1121', accountNumber: own, idempotencyKey: randomUUID() })).status).toBe(200);
    // The rule stays in the table, but it matches no more; the other number still does.
    expect((await rules()).filter((r) => r.kind === 'account').length).toBe(2);
    const afterOwn = await suggestion('OW2', org.slug, owner);
    expect(afterOwn.suggested).toBeNull();
    expect(afterOwn.candidates).toEqual([]);
    expect((await suggestion('OT2', org.slug, owner)).suggested).toMatchObject({ party: { id: beta }, reason: 'account' });
    // Batched path suppresses the own account and keeps the other party's account in one batched query (#8357).
    const batchAfter = await rpc('bank/matchGroups', await tokenFor(owner), { bankAccount: '1121', period: '2026-11' });
    expect(batchAfter.status).toBe(200);
    const itemsAfter = [...(batchAfter.body.clean as any[]), ...(batchAfter.body.look as any[])];
    expect(itemsAfter.map((item) => ({ id: item.line.id, partyId: item.suggested?.party?.id, reason: item.suggested?.reason }))).toEqual([
      { id: lineId.OT2, partyId: beta, reason: 'account' },
    ]);
  });
});
